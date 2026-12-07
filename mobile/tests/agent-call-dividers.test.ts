// Agent calls on the phone: dividers in the chat ("Alfie called Glory", "Glory responded") in the
// same place as on the computer, live, folded and after a reconnect, and no agent rail anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatTimeline, type Item } from "../src/features/chat/turn";
import type { Run } from "../src/link/types";

const T0 = 1_700_000_000_000;
const bots = [{ id: "alfie", name: "Alfie" }, { id: "glory", name: "Glory" }, { id: "scout", name: "Scout" }];
const calls = (items: Item[]) => items.filter((i): i is Extract<Item, { kind: "call" }> => i.kind === "call").map((i) => i.text);

const askRun = (status: "working" | "answered"): Run => ({
  id: "r1",
  chatId: "c1",
  botId: "alfie",
  title: "Ask Glory",
  time: T0,
  status: status === "working" ? "Working" : "Completed",
  ...(status === "answered" && { finished: T0 + 5000 }),
  steps: [{ id: "s0", name: "read", label: "Read notes", status: "Done", started: T0 + 100, finished: T0 + 200 }],
  teamwork: [{ id: "a1", botId: "glory", fromBotId: "alfie", message: "Review", status, started: T0 + 300, ...(status === "answered" && { finished: T0 + 4000, reply: "LGTM" }) }],
});

for (const fold of [false, true]) {
  test(`a finished ask draws one 'called' and one 'responded' divider before the reply (folded: ${fold})`, () => {
    const input = {
      messages: [
        { role: "user" as const, text: "Ask Glory", runId: "r1", time: T0 },
        { role: "assistant" as const, text: "Glory says LGTM", runId: "r1", time: T0 + 5000 },
      ],
      from: 0,
      runs: { r1: askRun("answered") },
      timeline: true,
      group: false,
      prefs: { steps: "show" as const, thinking: "show" as const, foldFinishedSteps: fold },
      bots,
    };
    const items = chatTimeline(input);
    assert.deepEqual(calls(items), ["Alfie called Glory", "Glory responded"]);
    const at = (text: string) => items.findIndex((i) => i.kind === "call" && i.text === text);
    const reply = items.findIndex((i) => i.kind === "message" && i.message.role === "assistant");
    assert.ok(at("Alfie called Glory") < at("Glory responded") && at("Glory responded") < reply);
    // A reconnect brings the same run as JSON: the same dividers, same keys, none twice.
    const again = chatTimeline({ ...input, runs: JSON.parse(JSON.stringify(input.runs)) });
    assert.deepEqual(again.filter((i) => i.kind === "call").map((i) => i.key), items.filter((i) => i.kind === "call").map((i) => i.key));
    assert.equal(items.some((i) => (i.kind as string) === "agent-rail"), false);
  });
}

test("a live ask has its 'called' divider only, and it is marked live", () => {
  const items = chatTimeline({
    messages: [{ role: "user", text: "Ask Glory", runId: "r1", time: T0 }],
    from: 0,
    runs: {},
    running: askRun("working"),
    timeline: true,
    group: false,
    prefs: { steps: "show", thinking: "show", foldFinishedSteps: true },
    bots,
  });
  const dividers = items.filter((i): i is Extract<Item, { kind: "call" }> => i.kind === "call");
  assert.deepEqual(dividers.map((d) => [d.text, d.live]), [["Alfie called Glory", true]]);
});

test("a group @mention: the divider calls the member, its reply, then 'responded'", () => {
  const run: Run = {
    id: "g1",
    chatId: "c1",
    title: "@Scout",
    time: T0,
    finished: T0 + 3000,
    status: "Completed",
    speakers: ["scout"],
    calls: [{ id: "g1:call:scout", botId: "scout", fromName: "Colt", via: "mention", status: "done", started: T0 + 10, finished: T0 + 2500 }],
  };
  for (const fold of [false, true]) {
    const items = chatTimeline({
      messages: [
        { role: "user", text: "@Scout check", runId: "g1", time: T0 },
        { role: "assistant", text: "Checked", runId: "g1", botId: "scout", time: T0 + 2000 },
      ],
      from: 0,
      runs: { g1: run },
      timeline: true,
      group: true,
      prefs: { steps: "show", thinking: "show", foldFinishedSteps: fold },
      bots,
    });
    const order = items.filter((i) => i.kind === "call" || (i.kind === "message" && i.message.role === "assistant")).map((i) => (i.kind === "call" ? i.text : "reply"));
    assert.deepEqual(order, ["Colt called Scout", "reply", "Scout responded"], "folded: " + fold);
  }
});

test("the chat history draws no agent rail: ChatScreen, Island and FoldRow no longer import AgentMessageRail", () => {
  const dir = join(__dirname, "../src/features/chat");
  for (const file of ["ChatScreen.tsx", "Island.tsx", "FoldRow.tsx", "Messages.tsx"]) {
    const source = readFileSync(join(dir, file), "utf8");
    assert.equal(/AgentMessageRail|IncomingAgentRail/.test(source), false, file);
  }
  // Both platforms draw agent-call and model-handoff dividers with the one ChatDivider.
  assert.match(readFileSync(join(dir, "ChatScreen.tsx"), "utf8"), /<ChatDivider text=\{item\.text\}/);
  assert.match(readFileSync(join(dir, "TurnRoute.tsx"), "utf8"), /export function HandoffDivider[\s\S]*<ChatDivider /);
});
