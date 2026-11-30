// What the `imsg` program (github.com/openclaw/imsg) can do on this Mac, read from `imsg status`.
//
// imsg has two tiers:
// - Basic works on any Mac: it reads ~/Library/Messages/chat.db and sends through AppleScript.
// - Advanced needs System Integrity Protection off and Messages started with `imsg launch`, which
//   injects imsg's helper into Messages (the IMCore bridge). Each private call the bridge makes is
//   a "selector" that imsg probes at launch; one macOS build may lack some (leaveChat, editMessage).
//
// Botkins offers a bot, a channel or another host only the commands this tier and these selectors
// support, so nothing is advertised that would fail.

/** The Basic commands: no bridge, no SIP change. `local` ones read chat.db or Contacts in place of the bridge. */
export const BASIC_COMMANDS = Object.freeze([
  "chats",
  "group",
  "history",
  "watch",
  "send",
  "react",
  "search",
  "stats",
  "scheduled",
  "chat-background status",
  "account --local",
  "whois --local",
  "nickname --local",
]);

/**
 * The bridge commands, each with the selectors it needs. `all` must all be there; of `any`, at
 * least one (imsg falls back between them, as edit does from editMessage to editMessageItemTranslation).
 */
export const ADVANCED_COMMANDS = Object.freeze({
  tapback: { all: ["sendReaction"] },
  "tapback --emoji": { all: ["emojiTapbackMessage"] },
  "poll send": { all: ["pollPayloadMessage"] },
  "poll vote": { all: ["pollVoteMessage"] },
  "poll unvote": { all: ["pollVoteMessage"] },
  "send-rich": { all: ["sendMessage"] },
  "send-rich --url": { all: ["sendMessage", "urlPreviewMessage"] },
  "send-multipart": { all: ["sendMultipart"] },
  "send-attachment": { all: ["sendAttachment"] },
  "send-sticker": { all: ["stickerSend"] },
  "send-sticker --attach-to": { all: ["stickerSend", "stickerAttach"] },
  "send-sticker --reply-to": { all: ["stickerSend", "stickerReplyTo"] },
  edit: { any: ["editMessage", "editMessageItem", "editMessageItemTranslation"] },
  unsend: { all: ["retractMessagePart"] },
  "delete-message": { all: ["deleteMessage"] },
  "notify-anyways": { all: ["notifyAnyways"] },
  typing: { all: ["typing"] },
  read: { all: ["read"] },
  "chat-mark": { all: ["markChatUnread"] },
  "chat-create": { all: ["createChat"] },
  "chat-name": { all: ["setDisplayName"] },
  "chat-photo": { all: ["updateGroupPhoto"] },
  "chat-add-member": { all: ["addParticipant"] },
  "chat-remove-member": { all: ["removeParticipant"] },
  "chat-leave": { all: ["leaveChat"] },
  "chat-delete": { any: ["deleteChat", "deleteChatRecoverable", "removeChat"] },
  account: {},
  whois: { all: ["checkIMessageAvailability"] },
  nickname: { all: ["nicknameLookup"] },
  "name-photo status": { all: ["namePhotoShouldOffer"] },
  "name-photo share": { all: ["namePhotoShare"] },
  "name-photo set": { all: ["namePhotoSet"] },
  "watch --bb-events": {},
});

/** The tapback kinds every Messages build has. Any other emoji is a custom tapback (bridge only). */
export const STANDARD_TAPBACKS = Object.freeze(["love", "like", "dislike", "laugh", "emphasize", "question"]);
/** `imsg react` (Basic) spells one of them differently. */
export const REACT_KINDS = Object.freeze(["love", "like", "dislike", "laugh", "emphasis", "question"]);
/** Expressive-send effects imsg names in its help. */
export const SEND_EFFECTS = Object.freeze([
  "slam", "loud", "gentle", "invisibleink", "impact",
  "confetti", "lasers", "fireworks", "balloons", "love", "celebration", "echo", "spotlight", "shootingstar",
]);

/** The status of a Mac where imsg couldn't be asked: Basic, with the reason. */
export function unknownStatus(reason = "unknown") {
  return { known: false, tier: "basic", reason, sip: "unknown", basic: false, bridge: { connected: false }, selectors: null, version: "" };
}

const flag = (value) => (typeof value === "boolean" ? value : undefined);

/** `imsg status --json`, or its text report, as one object. Anything it can't read is Basic, never Advanced. */
export function parseImsgStatus(output) {
  const text = typeof output === "string" ? output.trim() : "";
  if (!text) return unknownStatus("no_answer");
  let raw = null;
  try {
    raw = JSON.parse(text.split("\n").find((line) => line.trim().startsWith("{")) ?? text);
  } catch {
    raw = null;
  }
  return raw && typeof raw === "object" ? fromJson(raw) : fromText(text);
}

function fromJson(raw) {
  const sip = typeof raw.sip === "string" ? raw.sip.toLowerCase() : "unknown";
  const selectors = raw.selectors && typeof raw.selectors === "object" && !Array.isArray(raw.selectors)
    ? Object.fromEntries(Object.entries(raw.selectors).filter(([, v]) => typeof v === "boolean"))
    : null;
  return finish({
    version: typeof raw.version === "string" ? raw.version : "",
    sip,
    basic: flag(raw.basic_features) ?? true,
    connected: flag(raw.advanced_features) === true,
    bridgeVersion: Number.isFinite(Number(raw.bridge_version)) ? Number(raw.bridge_version) : undefined,
    helperVersion: typeof raw.helper_version === "string" ? raw.helper_version : undefined,
    selectors,
    message: typeof raw.message === "string" ? raw.message : "",
  });
}

/** The text report, for an imsg without --json on status. */
function fromText(text) {
  const section = (title) => {
    const at = text.search(new RegExp("^" + title, "mi"));
    if (at < 0) return "";
    const rest = text.slice(at).split("\n").slice(1);
    const lines = [];
    for (const line of rest) {
      if (line.trim() && !/^\s/.test(line)) break;
      lines.push(line);
    }
    return lines.join("\n");
  };
  const sip = (section("System Integrity Protection").trim().split("\n")[0] || "unknown").trim().toLowerCase();
  const advanced = section("Advanced features");
  const selectors = {};
  for (const match of advanced.matchAll(/^\s+([A-Za-z][\w]*):\s*(✓|✗|yes|no|true|false)\s*$/gm))
    selectors[match[1]] = /✓|yes|true/.test(match[2]);
  return finish({
    version: section("Version").trim().split("\n")[0]?.trim() || "",
    sip: /disabled/.test(sip) ? "disabled" : /enabled/.test(sip) ? "enabled" : "unknown",
    basic: /available/i.test(section("Basic features")) && !/not available|unavailable/i.test(section("Basic features")),
    connected: /bridge connected/i.test(advanced),
    bridgeVersion: Number(advanced.match(/bridge version:\s*v?(\d+)/i)?.[1]) || undefined,
    helperVersion: advanced.match(/helper dylib version:\s*(\S+)/i)?.[1],
    selectors: Object.keys(selectors).length ? selectors : null,
    message: "",
  });
}

function finish({ version, sip, basic, connected, bridgeVersion, helperVersion, selectors, message }) {
  // The bridge can't be there with SIP on, whatever a stale answer says.
  const live = connected && sip !== "enabled";
  const reason = live ? "bridge_connected" : sip === "enabled" ? "sip_enabled" : sip === "disabled" ? "bridge_inactive" : "unknown";
  return {
    known: true,
    version,
    sip,
    basic,
    tier: live ? "advanced" : "basic",
    reason,
    bridge: { connected: live, ...(bridgeVersion && { version: bridgeVersion }), ...(helperVersion && { helperVersion }) },
    selectors: live ? selectors : null,
    ...(message && { message }),
  };
}

/** Whether one bridge command works with these selectors. A bridge that lists none (an older imsg) is trusted. */
export function selectorsAllow(need, selectors) {
  if (!need) return false;
  if (!selectors) return true;
  const has = (name) => selectors[name] === true;
  if (need.all && !need.all.every(has)) return false;
  if (need.any && !need.any.some(has)) return false;
  return true;
}

/** Whether `command` (a key of BASIC_COMMANDS or ADVANCED_COMMANDS) works on a Mac with this status. */
export function supports(status, command) {
  if (BASIC_COMMANDS.includes(command)) return status?.basic !== false;
  if (status?.tier !== "advanced") return false;
  return selectorsAllow(ADVANCED_COMMANDS[command], status.selectors);
}

/**
 * What this Mac can do, for a host's capability document, a page or a skill: the tier, the commands
 * that work, and the bridge commands that this build of Messages lacks, with the selector that is missing.
 */
export function describeCapabilities(status) {
  const s = status ?? unknownStatus();
  const commands = BASIC_COMMANDS.filter((c) => supports(s, c));
  const unavailable = [];
  if (s.tier === "advanced") {
    for (const [command, need] of Object.entries(ADVANCED_COMMANDS)) {
      if (selectorsAllow(need, s.selectors)) commands.push(command);
      else unavailable.push({ command, missing: [...(need.all ?? []), ...(need.any ?? [])].filter((n) => s.selectors?.[n] !== true) });
    }
  }
  return {
    tier: s.tier,
    reason: s.reason,
    sip: s.sip,
    bridge: s.bridge,
    ...(s.version && { version: s.version }),
    commands,
    ...(unavailable.length && { unavailable }),
    ...(s.tier !== "advanced" && { setup: setupHint(s) }),
  };
}

/** One sentence on how to reach Advanced from here. */
export function setupHint(status) {
  if (status?.reason === "sip_enabled")
    return "Advanced iMessage features (tapbacks on a chosen message, effects, polls, edit, unsend, typing, read receipts) need System Integrity Protection off and `imsg launch`. Basic sending, reading and searching work as they are.";
  if (status?.reason === "bridge_inactive")
    return "SIP is off, but the IMCore bridge isn't running. Run `imsg launch` (or `imsg launch --install-agent` to keep it running after login).";
  return "Run `imsg status` to see which iMessage features this Mac has.";
}

/** Runs `imsg status --json` with the given launcher and reads it. Never throws: a Mac that can't be asked is Basic. */
export async function probeImsgStatus({ findImsg, launch, timeout = 8000 } = {}) {
  const file = findImsg?.();
  if (!file) return unknownStatus("imsg_missing");
  try {
    const run = await launch(file, ["status", "--json"], { timeout });
    if (run.missing) return unknownStatus("imsg_missing");
    if (run.code !== 0 || run.timedOut) return unknownStatus("status_failed");
    return parseImsgStatus(run.stdout);
  } catch {
    return unknownStatus("status_failed");
  }
}

/** A cache that always answers `status` and never runs imsg: for tests, and a host that already knows. */
export function fixedImsgStatus(status = unknownStatus("not_checked")) {
  const cache = new ImsgStatusCache({ probe: async () => cache.value });
  cache.value = status;
  cache.at = Number.MAX_SAFE_INTEGER;
  cache.stale = () => false;
  return cache;
}

/** A status kept for a while, so a sync caller (a tool list, a capability document) reads the last one and a refresh runs behind it. */
export class ImsgStatusCache {
  constructor({ probe, ttlMs = 5 * 60_000, now = Date.now } = {}) {
    this.probe = probe;
    this.ttlMs = ttlMs;
    this.now = now;
    this.value = unknownStatus("not_checked");
    this.at = 0;
    this.pending = null;
  }
  get() {
    return this.value;
  }
  stale() {
    return !this.at || this.now() - this.at > this.ttlMs;
  }
  /** Asks imsg again (once at a time) and keeps the answer. */
  refresh() {
    this.pending ??= Promise.resolve()
      .then(() => this.probe())
      .then((value) => {
        this.value = value ?? unknownStatus("status_failed");
        this.at = this.now();
        return this.value;
      }, () => {
        this.value = unknownStatus("status_failed");
        this.at = this.now();
        return this.value;
      })
      .finally(() => {
        this.pending = null;
      });
    return this.pending;
  }
  /** The last status; starts a refresh when it is old. */
  peek() {
    if (this.stale()) void this.refresh();
    return this.value;
  }
}
