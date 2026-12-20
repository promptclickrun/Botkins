// Agent calls on the phone: dividers in the chat ("Alfie called Glory", "Glory responded") in the
// same place as on the computer, live, folded and after a reconnect, and no agent rail anywhere.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement as el } from "react";
import { chatTimeline, type Item } from "../src/features/chat/turn";
import { isAgentMessage, viaLabel } from "../src/features/chat/agentRailModel";
import { continuesPerson, feedItemType } from "../src/features/chat/feedModel";
import type { Message, Run } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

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
      prefs: { work: fold ? ("lines" as const) : ("full" as const) },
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
    prefs: { work: "lines" },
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
      prefs: { work: fold ? "lines" : "full" },
      bots,
    });
    const order = items.filter((i) => i.kind === "call" || (i.kind === "message" && i.message.role === "assistant")).map((i) => (i.kind === "call" ? i.text : "reply"));
    assert.deepEqual(order, ["Colt called Scout", "reply", "Scout responded"], "folded: " + fold);
  }
});

test("the chat history draws no agent rail: ChatScreen, FoldRow and Messages don't import AgentMessageRail", () => {
  const dir = join(__dirname, "../src/features/chat");
  for (const file of ["ChatScreen.tsx", "FoldRow.tsx", "Messages.tsx"]) {
    const source = readFileSync(join(dir, file), "utf8");
    assert.equal(/AgentMessageRail|IncomingAgentRail/.test(source), false, file);
  }
  // Both platforms draw agent-call and model-handoff dividers with the one ChatDivider.
  assert.match(readFileSync(join(dir, "ChatScreen.tsx"), "utf8"), /<ChatDivider text=\{item\.text\}/);
  assert.match(readFileSync(join(dir, "TurnRoute.tsx"), "utf8"), /export function HandoffDivider[\s\S]*<ChatDivider /);
});

const from = { kind: "agent" as const, agentId: "alfie", name: "Gus", role: "Sam's assistant", about: "A lobster.", source: "Muse", emoji: "🦞", hostName: "Gus", via: "external" as const };

test("only an outside agent gets the External header instead of a call divider", async (t) => {
  const { IncomingAgentMessage } = phoneModule("../src/features/chat/IncomingAgentMessage", {
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 0.5 } },
    "@/ui": { T: "T", Badge: "Badge", Markdown: "Markdown", space: {}, radius: {}, useTheme: () => ({ colors: {} }) },
    "./TurnRoute": { ChatDivider: "ChatDivider" },
    "./HandoffBody": { HandoffBody: (props: any) => props.external ? el("T", { selectable: true }, props.text) : el("Markdown", { text: props.text }), withHandoffSlot: (surface: unknown) => surface },
    "./A2uiSurface": { A2uiSurface: (props: any) => el("View", {}, el("Surface", { surface: props.surface }), props.localContent?.children) },
  });
  const props = { bots: new Map(bots.map((bot) => [bot.id, bot])), calledBotId: "glory" };
  const message = { role: "user", text: "Is the **build** green?", from };
  const screen = await mount(el(IncomingAgentMessage, { ...props, message }));
  t.after(screen.unmount);
  const row = screen.root.root;
  const surface = () => row.findByType("Surface").props.surface;
  assert.equal(surface().components[0].status, "External agent");
  assert.equal(surface().components[0].title, "🦞 Gus");
  assert.equal(surface().components.find((c: any) => c.id === "meta").text, "via Muse");
  assert.equal(row.findAllByType("ChatDivider").length, 0);
  assert.equal(row.findByType("T").props.children, message.text);
  assert.equal(row.findByType("T").props.selectable, true);
  assert.equal(row.findAllByType("Markdown").length, 0);

  const internal = await mount(el(IncomingAgentMessage, { ...props, message: { ...message, from: { kind: "bot", botId: "alfie", via: "teamwork" } } }));
  t.after(internal.unmount);
  assert.equal(internal.root.root.findByType("Surface").props.surface.components[0].title, "Alfie called Glory");
  assert.equal(internal.root.root.findByType("Surface").props.surface.components[0].status, "Message");

  const update = { ...message, steeredRunId: "r1", from: { kind: "bot", botId: "alfie", name: "Alfie", via: "task" } };
  const live = await mount(el(IncomingAgentMessage, { ...props, message: update }));
  t.after(live.unmount);
  assert.equal(live.root.root.findByType("Surface").props.surface.components[0].title, "Live update from Alfie");
  assert.equal(live.root.root.findByType("Surface").props.surface.components[0].status, "Live update");
  assert.equal(live.root.root.findByType("Markdown").props.text, update.text);
});

test("the external reply label follows its run from streaming to history, not the adjacent message", () => {
  const run: Run = { id: "r1", chatId: "c1", title: "Check the build", time: T0, status: "Working" };
  const messages: Message[] = [
    { role: "user", text: "Check the build", runId: run.id, from },
    { role: "assistant", text: "Checking", runId: run.id, interim: true },
    { role: "command", text: "Switching model", runId: run.id },
  ];
  const input = { messages, from: 0, runs: {}, timeline: true, group: false, prefs: { work: "lines" as const } };
  const live = { stream: "Green" };
  const labeled = (items: Item[]) => items.filter((item) => (item.kind === "live" || item.kind === "message") && item.externalReply).map((item) => item.key);
  assert.deepEqual(labeled(chatTimeline({ ...input, running: run, live })), ["live"]);
  messages.push(
    { role: "assistant", text: "Green", runId: run.id, botId: "scout" },
    { role: "user", text: "Next", from: { kind: "bot", botId: "alfie", name: "Alfie", via: "remote" }, runId: "r2" },
    { role: "assistant", text: "Done", runId: "r2" },
    { role: "user", text: "And now?", runId: "r3" },
  );
  const runs = { r1: { ...run, status: "Completed", finished: T0 + 500 } };
  assert.deepEqual(labeled(chatTimeline({ ...input, runs, running: { ...run, id: "r3" }, live })), ["m3"]);
  assert.deepEqual(labeled(chatTimeline(input)), ["m3"], "history without run details");
});

test("an outside agent's message never continues a person's row", () => {
  const message = { role: "user" as const, text: "Is the build green?", from };
  assert.equal(isAgentMessage(message), true);
  assert.equal(viaLabel("external"), "External agent");
  // The list draws it as an agent's row, and it never continues a person's run of messages.
  const row = { kind: "message", key: "g", message } as never;
  const ana = { kind: "message", key: "a", message: { role: "user", text: "Hi", author: { memberId: "m_ana", name: "Ana" } } } as never;
  assert.equal(feedItemType(row), "message:agent");
  assert.equal(continuesPerson(ana, row, "owner"), false);
  assert.equal(continuesPerson(row, ana, "owner"), false);
});
