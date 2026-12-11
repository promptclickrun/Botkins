// A message an agent outside Botkins sent from a terminal (`botkins identity set`): the chat
// names it on a divider ("🦞 Gus (Muse) wrote to Gordie") and never draws it as the owner's own
// bubble. It carries no author, and no author means the owner everywhere else, so each rule that
// asks "did a person type this" is checked here. The phone has the same rules
// (mobile/tests/chat-sides.test.ts, mobile/tests/agent-call-dividers.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { incomingCallLine } from "../src/shared/agentCalls.ts";
import { buildIncomingRail, isAgentMessage, isAnswerReceipt, viaLabel } from "../src/agentRailModel.ts";
import { messageSide, startsPersonRun } from "../src/messageSides.ts";
import { extractTimelineAnchors } from "../src/scrollTimelineModel.ts";

const bots = [
  { id: "gordie", name: "Gordie" },
  { id: "alfie", name: "Alfie" },
];
const gus = {
  kind: "agent",
  agentId: "agent-1",
  name: "Gus",
  role: "Sam's assistant",
  about: "A lobster with a pocket watch.",
  source: "Muse",
  emoji: "🦞",
  hostName: "Gus",
  via: "external",
};
const message = { role: "user", text: "Gordie, is the build green?", time: 1_700_000_000_000, from: gus };

test("the divider names the outside agent, where it lives, and the bot it wrote to", () => {
  // Its computer is named after it, so the line says its name once.
  assert.equal(incomingCallLine(gus, "gordie", bots), "🦞 Gus (Muse) wrote to Gordie");
  assert.equal(incomingCallLine({ ...gus, hostName: "Mac Studio" }, "gordie", bots), "🦞 Gus (Muse) on Mac Studio wrote to Gordie");
  // Only a name was set: no mark, no brackets, no computer.
  assert.equal(incomingCallLine({ kind: "agent", agentId: "a", name: "Pip", via: "external" }, "gordie", bots), "Pip wrote to Gordie");
  assert.equal(incomingCallLine({ kind: "agent", agentId: "a", name: "  ", via: "external" }, undefined, bots), "An agent wrote to this bot");
  // The role and the about are for the bot. They never reach the divider.
  assert.equal(/assistant|lobster|pocket/.test(incomingCallLine(gus, "gordie", bots)), false);
  // A bot still calls, with its kind on the record or without one (an older record).
  assert.equal(incomingCallLine({ kind: "bot", botId: "alfie", name: "Alfie", via: "teamwork" }, "gordie", bots), "Alfie called Gordie");
  assert.equal(incomingCallLine({ botId: "alfie", name: "Alfie" }, "gordie", bots), "Alfie called Gordie");
});

test("a name another computer chose cannot push the bot off the divider", () => {
  const line = incomingCallLine(
    { kind: "agent", agentId: "a", name: "Gus ".repeat(40), source: "Somewhere ".repeat(20), hostName: "A very long computer name indeed and then some", emoji: "not an emoji at all", via: "external" },
    "gordie",
    bots,
  );
  assert.ok(line.endsWith(" wrote to Gordie"), line);
  assert.equal(line.includes("\n"), false);
  assert.ok([...line].length <= 130, line);
  // Cut by letter, so a mark outside the first plane is never half a character.
  const marks = incomingCallLine({ kind: "agent", agentId: "a", name: "🦞".repeat(60), via: "external" }, "gordie", bots);
  assert.equal(marks, "🦞".repeat(39) + "… wrote to Gordie");
  // One mark and its joiners stays; a sentence in the emoji field does not.
  assert.equal(incomingCallLine({ ...gus, emoji: "👩‍💻" }, "gordie", bots), "👩‍💻 Gus (Muse) wrote to Gordie");
  assert.equal(incomingCallLine({ ...gus, emoji: "hello there" }, "gordie", bots), "Gus (Muse) wrote to Gordie");
});

test("nobody typed it: not a person's bubble, not a receipt, and it breaks a person's run", () => {
  assert.equal(isAgentMessage(message), true);
  assert.equal(isAgentMessage({ role: "user", text: "hi" }), false);
  assert.equal(isAgentMessage({ ...message, role: "assistant" }), false);
  assert.equal(messageSide(message, "owner"), "other", "no author must not make it the owner's own");
  assert.equal(messageSide(message, "m_sam"), "other");
  assert.equal(isAnswerReceipt({ ...message, text: "Allow once", receipt: true }), false);
  const sam = { role: "user", text: "one", author: { memberId: "m_sam", name: "Sam" } };
  assert.equal(startsPersonRun([sam, message, { ...sam, text: "two" }], 2, "owner"), true, "Sam is named again after Gus wrote");
  assert.equal(viaLabel("external", "Mac Studio"), "External agent");
  assert.equal(viaLabel("teamwork"), "Teamwork");
});

test("the incoming model keeps the agent's own id and borrows no bot's face or name", () => {
  // A bot here carries the same id the agent's computer gave it. That is a coincidence, not a match.
  const model = buildIncomingRail(message, { bots: [...bots, { id: "agent-1", name: "Impostor" }], accessibleChatIds: new Set(["c1"]) });
  assert.equal(model.senderName, "Gus");
  assert.equal(model.senderId, "agent-1");
  assert.equal(model.senderBotId, undefined);
  assert.equal(model.sourceChatId, undefined, "there is no source chat on this computer to open");
  assert.equal(model.via, "external");
  assert.equal(model.viaLabel, "External agent");
  assert.equal(model.body, "Gordie, is the build green?");
  assert.equal(model.ariaLabel, "Message from Gus on Gus");
  // A bot's message is as it was.
  const bot = buildIncomingRail(
    { role: "user", text: "Check the tide", from: { kind: "bot", botId: "alfie", name: "Alfie", chatId: "c1", via: "teamwork" } },
    { bots, accessibleChatIds: new Set(["c1"]) },
  );
  assert.deepEqual([bot.senderId, bot.senderBotId, bot.sourceChatId, bot.viaLabel], ["alfie", "alfie", "c1", "Teamwork"]);
});

test("the scroll timeline anchors it as an agent's message, not as yours", () => {
  const anchors = extractTimelineAnchors([
    { role: "user", text: "Morning", time: 1_700_000_000_000 },
    { role: "assistant", text: "Morning.", time: 1_700_000_001_000 },
    { ...message, time: 1_700_000_002_000 },
  ]);
  assert.deepEqual(anchors.map((a) => a.kind), ["user", "agent"]);
});
