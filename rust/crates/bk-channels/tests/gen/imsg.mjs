// Vectors for what the Mac's imsg can do (imsg-capabilities.mjs) and for the iMessage adapter's pure helpers.
import { load, record, NOW } from "./lib.mjs";

const caps = await load("imsg-capabilities.mjs");
const imessage = await load("channels/adapters/imessage.mjs");
const mactools = await load("mactools.mjs");

const SELECTORS = {
  addParticipant: true, checkIMessageAvailability: true, createChat: true, deleteChat: false, deleteChatRecoverable: true,
  deleteMessage: true, editMessage: false, editMessageItem: false, editMessageItemTranslation: true, emojiTapbackMessage: true,
  leaveChat: false, markChatUnread: true, namePhotoSet: true, namePhotoShare: true, namePhotoShouldOffer: true, nicknameLookup: true,
  notifyAnyways: true, pollPayloadMessage: true, pollVoteMessage: true, read: true, removeChat: true, removeParticipant: true,
  retractMessagePart: true, sendAttachment: true, sendMessage: true, sendMultipart: true, sendReaction: true, setDisplayName: true,
  stickerAttach: true, stickerReplyTo: false, stickerSend: true, typing: true, updateGroupPhoto: true, urlPreviewMessage: true,
};
const BRIDGE_JSON = JSON.stringify({
  typing_indicators: true, sip: "disabled", helper_version: "0.21.1", advanced_features: true, bridge_version: 2,
  basic_features: true, v2_ready: true, selectors: SELECTORS, read_receipts: true, version: "0.21.1",
  message: "Connected to Messages.app. IMCore features available.",
});
const BRIDGE_TEXT = [
  "imsg Status Report", "==================", "", "Version:", "  0.21.1", "", "Basic features (send, receive, history):", "  Available", "",
  "System Integrity Protection (SIP):", "  disabled", "", "Advanced features (typing, read receipts):", "  Available - IMCore bridge connected",
  "  bridge version: v2 (v2 inbox active)", "  helper dylib version: 0.21.1", "  selectors:",
  ...Object.entries(SELECTORS).map(([name, on]) => "    " + name + ": " + (on ? "✓" : "✗")), "", "Available bridge commands:",
  "  Send: imsg send-rich, send-multipart, send-attachment, send-sticker, tapback",
].join("\n");

const outputs = [
  "", "   ", "garbage", "not json at all\nsecond line", "[]", "{}", "[1,2]", "null", "42",
  JSON.stringify({ version: "0.21.1", sip: "enabled", basic_features: true, advanced_features: true, selectors: SELECTORS }),
  JSON.stringify({ sip: "disabled", basic_features: true, advanced_features: false }),
  JSON.stringify({ sip: "DISABLED", advanced_features: true, basic_features: false, version: 3 }),
  JSON.stringify({ sip: "disabled", advanced_features: true, selectors: { typing: true, read: false } }),
  JSON.stringify({ sip: "disabled", advanced_features: true, selectors: {} }),
  JSON.stringify({ sip: "disabled", advanced_features: true, selectors: "x" }),
  BRIDGE_JSON, BRIDGE_TEXT,
  "log line\n" + BRIDGE_JSON + "\n",
  "banner\n" + BRIDGE_TEXT,
  BRIDGE_TEXT.replace("Available - IMCore bridge connected", "Not available"),
  BRIDGE_TEXT.replace("disabled", "enabled"),
  BRIDGE_TEXT.replace("  Available\n", "  Not available\n"),
  "imsg Status Report\nSystem Integrity Protection (SIP):\n  unknown\n",
  "System Integrity Protection (SIP):\n  disabled\nAdvanced features (typing, read receipts):\n  Available - IMCore bridge connected\n",
];
const statuses = outputs.map((output) => ({ output, ...record(() => caps.parseImsgStatus(output)) }));

const commands = [...caps.BASIC_COMMANDS, ...Object.keys(caps.ADVANCED_COMMANDS), "typing", "read", "unknown-command", "", "edit", "chat-delete", "chat-leave"];
const supportCases = [];
for (const [at, s] of statuses.entries()) {
  if (!s.ok) continue;
  supportCases.push({ at, supports: commands.map((command) => caps.supports(s.ok, command)), describe: caps.describeCapabilities(s.ok), hint: caps.setupHint(s.ok), label: imessage.tierLabel(s.ok), channel: imessage.imessageChannelCapabilities(s.ok) });
}
const none = { describe: caps.describeCapabilities(undefined), describeNull: record(() => caps.describeCapabilities(null)), channel: imessage.imessageChannelCapabilities(undefined), label: imessage.tierLabel(undefined), supportsNone: commands.map((c) => caps.supports(undefined, c)) };

const selectorCases = [];
for (const command of Object.keys(caps.ADVANCED_COMMANDS)) {
  for (const selectors of [undefined, null, {}, { typing: true }, SELECTORS, { ...SELECTORS, editMessageItemTranslation: false }]) {
    selectorCases.push({ command, selectors: selectors === undefined ? "undefined" : selectors, ...record(() => caps.selectorsAllow(caps.ADVANCED_COMMANDS[command], selectors)) });
  }
}
selectorCases.push({ command: "none", selectors: "undefined", ...record(() => caps.selectorsAllow(undefined, undefined)) });

const presence = [];
for (const action of ["typing", "typing_stop", "read", "other", undefined, ""]) {
  for (const chat of ["42", " 7 ", "123456789012", "1234567890123", "", "abc", "4 2", undefined, null, 12, "٣"]) {
    presence.push({ action: action ?? "undefined", chat: chat === undefined ? "undefined" : chat, ...record(() => imessage.presenceArgs(action, chat)) });
  }
}

const base = { chat_id: 12, sender: "+15550001", text: "hello", date: "2023-11-14T22:13:20.000Z" };
const rawEvents = [
  [base, ""], [base, "bot"], [{ ...base, is_from_me: true }, ""], [{ ...base, isFromMe: 1 }, ""], [{ ...base, chat_id: "" }, ""], [{ ...base, chat_id: null }, ""],
  [{ ...base, chat_id: undefined, chatId: 5 }, ""], [{ ...base, chat_id: undefined, chat: { id: 9 } }, ""], [{ ...base, text: "   " }, ""], [{ ...base, text: undefined, body: "from body" }, ""],
  [{ ...base, text: 5, body: 6 }, ""], [{ ...base, text: "", attachments: [{ filename: "a.png", mime_type: "image/png", size: 10, path: "/tmp/a.png" }] }, ""],
  [{ ...base, text: "", attachments: [{ name: "n", uti: "public.jpeg", total_bytes: "20" }, null, 5, {}, { size: "x", transfer_name: "t.txt" }] }, ""],
  [{ ...base, participants: [1, 2, 3] }, ""], [{ ...base, participants: [1, 2] }, ""], [{ ...base, is_group: true, text: "hey @Botty look" }, "botty"],
  [{ ...base, is_group: true, text: "hey botty look" }, " Botty "], [{ ...base, is_group: true, text: "no mention" }, "botty"], [{ ...base, is_group: true, text: "alias ping" }, "x", ["ping", "  "]],
  [{ ...base, is_group: true, text: "x", mentions_bot: true }, ""], [{ ...base, chat: { is_group: true, participants: [1] }, text: "hi bot" }, "bot"],
  [{ ...base, sender: undefined, sender_id: "sid" }, ""], [{ ...base, sender: undefined, author: { id: "aid", name: "Ann" } }, ""], [{ ...base, sender: undefined }, ""],
  [{ ...base, sender: " +1 ", sender_name: "  Una  " }, ""], [{ ...base, guid: "G-1" }, ""], [{ ...base, id: 77 }, ""],
  [{ params: { message: { ...base } } }, ""], [{ params: { ...base } }, ""], [{ message: { ...base } }, ""], [{ params: 5, ...base }, ""],
  [{ ...base, date: 1700000000000 }, ""], [{ ...base, date: "2023-11-14" }, ""], [{ ...base, date: undefined, created_at: "2023-11-14T22:13:20Z" }, ""], [{ ...base, date: undefined, createdAt: 1700000001000 }, ""],
  [{ ...base, date: undefined, timestamp: "2023-11-14T22:13:21.5+01:00" }, ""],
  [null, ""], [undefined, ""], ["text", ""], [5, ""], [[], ""],
];
const events = rawEvents.map(([raw, handle, aliases]) => ({ raw: raw === undefined ? "undefined" : raw, handle, aliases: aliases ?? [], ...record(() => imessage.normalizeImsgEvent(raw, { botHandle: handle, botAliases: aliases ?? [] })) }));

const blocks = ["", "x", "not allowed to send apple events", "Not authorized to send Apple events to Messages", "osascript is not allowed assistive access", "(-1743)", "Full Disk Access", "operation not permitted", "EPERM", "unable to open database", "permission denied", undefined, null, "AUTHORIZATION DENIED"].map((text) => ({
  text: text === undefined ? "undefined" : text,
  automation: record(() => imessage.isAutomationPermissionBlock(text)), automationTimed: record(() => imessage.isAutomationPermissionBlock(text, true)), disk: record(() => imessage.isFullDiskPermissionBlock(text)),
}));

const options = [["--text", "hello"], ["--text", "-dash"], ["--chat-id", ""], ["--x", "--"], ["--x", "a b"]].map(([name, value]) => ({ name, value, args: mactools.option ? record(() => mactools.option(name, value)) : null }));

export async function generate() {
  return {
    statuses, supportCases, none, selectorCases, presence, events, blocks, options,
    unknown: ["unknown", "not_checked", "x", undefined, ""].map((reason) => ({ reason: reason ?? "undefined", ...record(() => caps.unknownStatus(reason)) })),
    waiting: [undefined, "", "Studio", " "].map((label) => ({ label: label ?? "undefined", text: imessage.permissionWaitingDetail(label) })),
    commands: { basic: [...caps.BASIC_COMMANDS], advanced: Object.keys(caps.ADVANCED_COMMANDS), tapbacks: [...caps.STANDARD_TAPBACKS], react: [...caps.REACT_KINDS], effects: [...caps.SEND_EFFECTS] },
    words: { missing: mactools.IMSG_MISSING, noDisk: mactools.NO_DISK_ACCESS, install: mactools.IMSG_INSTALL },
    now: NOW,
  };
}
