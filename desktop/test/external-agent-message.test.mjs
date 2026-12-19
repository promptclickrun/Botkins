// A message an agent outside Botkins sent from a terminal (`botkins identity set`): the chat
// names it in an external inset and never draws it as the owner's own
// bubble. It carries no author, and no author means the owner everywhere else, so each rule that
// asks "did a person type this" is checked here. The phone has the same rules
// (mobile/tests/chat-sides.test.ts, mobile/tests/agent-call-dividers.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { externalAgentIdentity, incomingCallLine } from "../src/shared/agentCalls.ts";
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

test("the inset names any external agent without requiring a source or repeating its host", () => {
  assert.deepEqual(externalAgentIdentity(gus), { name: "🦞 Gus", detail: "via Muse" });
  const pip = { kind: "agent", agentId: "a", name: "Pip" };
  assert.deepEqual(externalAgentIdentity(pip), { name: "Pip", detail: "" });
  assert.deepEqual(externalAgentIdentity({ ...pip, source: "New SDK", hostName: "Studio" }), { name: "Pip", detail: "via New SDK on Studio" });
  assert.deepEqual(externalAgentIdentity({ ...pip, name: "  ", hostName: "Studio" }), { name: "An agent", detail: "on Studio" });
  // A bot still calls, with its kind on the record or without one (an older record).
  assert.equal(incomingCallLine({ kind: "bot", botId: "alfie", name: "Alfie", via: "teamwork" }, "gordie", bots), "Alfie called Gordie");
  assert.equal(incomingCallLine({ botId: "alfie", name: "Alfie" }, "gordie", bots), "Alfie called Gordie");
});

test("the sender header bounds remote labels without splitting a mark", () => {
  const { name, detail } = externalAgentIdentity(
    { kind: "agent", agentId: "a", name: "Gus ".repeat(40), source: "Somewhere ".repeat(20), hostName: "A very long computer name indeed and then some", emoji: "not an emoji at all", via: "external" },
  );
  assert.ok([...name].length <= 40 && [...detail].length <= 68);
  // Cut by letter, so a mark outside the first plane is never half a character.
  const marks = externalAgentIdentity({ kind: "agent", agentId: "a", name: "🦞".repeat(60) });
  assert.equal(marks.name, "🦞".repeat(39) + "…");
  // One mark and its joiners stays; a sentence in the emoji field does not.
  assert.equal(externalAgentIdentity({ ...gus, emoji: "👩‍💻" }).name, "👩‍💻 Gus");
  assert.equal(externalAgentIdentity({ ...gus, emoji: "hello there" }).name, "Gus");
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

test("a thread prompt keeps the requesting person's author without being shown as their message", () => {
  const m = {role:"user", text:"Review the report", author:{memberId:"owner"}, time:12,
    handoffFrom:{kind:"bot",via:"thread",botId:"alfie",name:"Alfie"}};
  assert.equal(isAgentMessage(m), true);
  assert.equal(isAgentMessage({...m,role:"assistant"}), false);
  assert.equal(messageSide(m,"owner"),"other");
  assert.equal(extractTimelineAnchors([m])[0].kind,"agent");
  assert.equal(m.from,undefined);
});

test("the scroll timeline anchors it as an agent's message, not as yours", () => {
  const anchors = extractTimelineAnchors([
    { role: "user", text: "Morning", time: 1_700_000_000_000 },
    { role: "assistant", text: "Morning.", time: 1_700_000_001_000 },
    { ...message, time: 1_700_000_002_000 },
  ]);
  assert.deepEqual(anchors.map((a) => a.kind), ["user", "agent"]);
});
