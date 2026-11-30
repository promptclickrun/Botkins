// What imsg can do on a Mac, read from `imsg status` (desktop/imsg-capabilities.mjs). The bridge
// status and text report are what imsg 0.21.1 printed on a Mac with SIP off and `imsg launch` run.
import test from "node:test";
import assert from "node:assert/strict";
import {
  describeCapabilities,
  ImsgStatusCache,
  parseImsgStatus,
  probeImsgStatus,
  supports,
} from "../desktop/imsg-capabilities.mjs";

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
  "imsg Status Report",
  "==================",
  "",
  "Version:",
  "  0.21.1",
  "",
  "Basic features (send, receive, history):",
  "  Available",
  "",
  "System Integrity Protection (SIP):",
  "  disabled",
  "",
  "Advanced features (typing, read receipts):",
  "  Available - IMCore bridge connected",
  "  bridge version: v2 (v2 inbox active)",
  "  helper dylib version: 0.21.1",
  "  selectors:",
  ...Object.entries(SELECTORS).map(([name, on]) => "    " + name + ": " + (on ? "✓" : "✗")),
  "",
  "Available bridge commands:",
  "  Send: imsg send-rich, send-multipart, send-attachment, send-sticker, tapback",
].join("\n");

test("SIP on is Basic: no bridge command is supported, whatever else the answer says", () => {
  const status = parseImsgStatus(JSON.stringify({ version: "0.21.1", sip: "enabled", basic_features: true, advanced_features: true, selectors: SELECTORS }));
  assert.equal(status.tier, "basic");
  assert.equal(status.reason, "sip_enabled");
  assert.equal(status.bridge.connected, false);
  assert.ok(supports(status, "history") && supports(status, "whois --local") && supports(status, "chat-background status"));
  for (const command of ["tapback", "typing", "read", "edit", "poll send"]) assert.equal(supports(status, command), false, command);
  const caps = describeCapabilities(status);
  assert.ok(!caps.unavailable);
  assert.match(caps.setup, /System Integrity Protection off/);
});

test("SIP off with the bridge not running is Basic, with the step to start it", () => {
  const status = parseImsgStatus(JSON.stringify({ sip: "disabled", basic_features: true, advanced_features: false }));
  assert.equal(status.tier, "basic");
  assert.equal(status.reason, "bridge_inactive");
  assert.equal(supports(status, "typing"), false);
  assert.match(describeCapabilities(status).setup, /imsg launch/);
});

test("SIP off with the bridge connected is Advanced, gated per selector", () => {
  for (const output of [BRIDGE_JSON, BRIDGE_TEXT]) {
    const status = parseImsgStatus(output);
    assert.equal(status.tier, "advanced");
    assert.equal(status.version, "0.21.1");
    assert.deepEqual(status.bridge, { connected: true, version: 2, helperVersion: "0.21.1" });
    // edit works through editMessageItemTranslation although the older selectors are missing.
    assert.equal(supports(status, "edit"), true);
    // chat-delete falls back to the recoverable delete; leave and sticker replies have no fallback.
    assert.equal(supports(status, "chat-delete"), true);
    assert.equal(supports(status, "chat-leave"), false);
    assert.equal(supports(status, "send-sticker --reply-to"), false);
    assert.equal(supports(status, "send-sticker --attach-to"), true);
    for (const command of ["tapback", "tapback --emoji", "poll vote", "send-rich --url", "typing", "read", "unsend", "watch --bb-events"])
      assert.equal(supports(status, command), true, command);
    const caps = describeCapabilities(status);
    assert.deepEqual(caps.unavailable, [
      { command: "send-sticker --reply-to", missing: ["stickerReplyTo"] },
      { command: "chat-leave", missing: ["leaveChat"] },
    ]);
    assert.ok(!caps.setup);
  }
});

test("a bridge that lists no selectors (an older imsg) is trusted; an answer that can't be read is Basic", () => {
  assert.equal(supports(parseImsgStatus(JSON.stringify({ sip: "disabled", advanced_features: true })), "chat-leave"), true);
  for (const output of ["", "garbage", "{not json"]) assert.equal(parseImsgStatus(output).tier, "basic");
});

test("probing runs `imsg status --json` and never throws; the cache asks once at a time", async () => {
  const runs = [];
  const launch = async (file, args) => {
    runs.push([file, ...args]);
    return { code: 0, stdout: BRIDGE_JSON, stderr: "" };
  };
  assert.equal((await probeImsgStatus({ findImsg: () => "/x/imsg", launch })).tier, "advanced");
  assert.deepEqual(runs, [["/x/imsg", "status", "--json"]]);
  assert.equal((await probeImsgStatus({ findImsg: () => null, launch })).reason, "imsg_missing");
  assert.equal((await probeImsgStatus({ findImsg: () => "/x/imsg", launch: async () => ({ code: 1, stdout: "", stderr: "boom" }) })).reason, "status_failed");
  assert.equal((await probeImsgStatus({ findImsg: () => "/x/imsg", launch: async () => { throw new Error("no"); } })).reason, "status_failed");

  let now = 0;
  let asked = 0;
  const cache = new ImsgStatusCache({ probe: async () => (asked++, parseImsgStatus(BRIDGE_JSON)), ttlMs: 100, now: () => now });
  assert.equal(cache.peek().tier, "basic", "the first look answers at once, before imsg has been asked");
  await Promise.all([cache.refresh(), cache.refresh()]);
  assert.equal(asked, 1);
  assert.equal(cache.peek().tier, "advanced");
  now = 500;
  cache.peek();
  await cache.pending;
  assert.equal(asked, 2, "an old status is asked again");
});
