import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el, Fragment, Profiler } from "react";
import { Marked } from "marked";
import { useApp } from "../src/state/store";
import { mount, phoneModule } from "./render-phone";
import { setup } from "./smooth-link";
import { ledgerSnapshot, resetLedger, setLedgerEnabled } from "../src/state/ledger";
import { BotAvatar, WorkingChat } from "./working-chat";

const native = { Text: "Text", View: "View", StyleSheet: {}, Platform: { OS: "ios" } };
const prefs = phoneModule("../src/state/chatPrefs", { "react-native": native, "@/state/keep": { readKept: async () => null } });
let lexed = 0;
class CountedMarked extends Marked {
  lexer(text: string, options?: Parameters<Marked["lexer"]>[1]) {
    lexed += text.length;
    return super.lexer(text, options);
  }
}
const theme = { colors: { ink: "ink" }, type: { callout: {}, footnote: {}, small: {} } };
const openLink = () => {};
const { Markdown } = phoneModule("../src/ui/Markdown", {
  "expo-clipboard": {}, "lucide-react-native": {}, "react-native": native, marked: { Marked: CountedMarked },
  "@/state/chatPrefs": prefs, "./haptics": {}, "./Tap": {}, "./theme": { useTheme: () => theme },
  "./LinkHold": { LinkHold: createContext(null), MessageLink: createContext(openLink), openLink },
});
let selections = 0;
const countedStore = {
  useApp(select) {
    return useApp((state) => select(new Proxy(state, { get(target, key) {
      if (key === "texts") selections++;
      return Reflect.get(target, key);
    } })));
  },
};
const { LiveTurn } = phoneModule("../src/features/chat/LiveTurn", {
  "./AnswerText": { AnswerText: Markdown },
  "@/state/store": countedStore, "react-native": native, "@/ui": { Markdown, T: "T", space: { sm: 8 }, useTheme: () => ({ colors: { surface: "#ffffff", ink: "#111111", line: "#e5e5e5" } }) }, "@/state/chatPrefs": prefs,
  "@/state/prefs": { usePrefs: (sel: (p: { agentMessages: string; agentBubbleColor: string }) => unknown) => sel({ agentMessages: "canvas", agentBubbleColor: "theme" }) },
  "@/state/hooks": { useChatActivity: () => "talking", activityLabel: () => "Replying" }, "./Aside": { Aside: "Aside" }, "./LiveThought": { LiveThought: "LiveThought" },
});

for (const [on, otherWork, relay] of [[true, false, false], [true, true, false], [true, false, true], [true, true, true], [false, false, false], [false, false, true]]) {
  test(`${relay ? "relay" : "direct"}: ten seconds of reply tokens with streaming ${on ? "on" : "off"} and ${otherWork ? "busy" : "quiet"} other chats`, async (t) => {
    const { backend, mine, wire, timers, additions, start, client, advance, step } = await setup(t, relay, {
      textStreaming: (route) => prefs.textMode(on, route, useApp.getState().parts.meta?.capabilities),
    });
    backend.state.streams[mine.id] = "Ready ";
    backend.changed();
    client.watch([mine.id]);
    await start();
    const item = { kind: "live", bodyMode: "raw", key: "reply", text: "", thinking: "" } as const;
    const bots = new Map();
    let historyRenders = 0;
    function History() {
      useApp((state) => state.chats[mine.id]?.messages);
      historyRenders++;
      return null;
    }
    let clockRenders = 0;
    let draws = 0;
    const screen = await mount(el(Fragment, null, el(History),
      el(Profiler, { id: "working", onRender: () => { clockRenders++; } }, el(WorkingChat, { chatId: mine.id })),
      el(Profiler, { id: "reply", onRender: () => { draws++; } }, el(LiveTurn, { chatId: mine.id, bots, group: false, item }))));
    t.after(screen.unmount);
    await act(async () => {
      for (const view of screen.root.root.findAll((node) => node.type === "View" && typeof node.props.onLayout === "function")) {
        view.props.onLayout({ nativeEvent: { layout: { width: 120 } } });
      }
    });
    const before = { ...wire };
    timers.reset();
    let updates = 0;
    const stop = useApp.subscribe(() => updates++);
    t.after(stop);
    draws = selections = historyRenders = lexed = clockRenders = 0;
    additions.length = 0;
    const perSecond: number[] = [];
    let previous = 0;
    for (let i = 0; i < 500; i++) {
      backend.state.streams[mine.id] += "word ";
      if (otherWork && i % 5 === 0) step();
      else backend.changed();
      await act(() => advance(20));
      if (i % 50 === 49) {
        perSecond.push(additions.length - previous);
        previous = additions.length;
      }
    }
    const received = additions.length;
    t.diagnostic(JSON.stringify({ syncs: wire.syncs - before.syncs, received, updates, replyRenders: draws, historyRenders, bodySelectorCalls: selections, lexerInput: lexed, clockRenders, sentBytes: wire.sentBytes - before.sentBytes, receivedBytes: wire.receivedBytes - before.receivedBytes, perSecond, timers: timers.snapshot() }));
    assert.equal(historyRenders, 0);
    assert.equal(clockRenders, 0, "a reply token and a Ripple step never redraw the action");
    assert.equal(timers.snapshot().fired["features/chat/useElapsedClock.ts"] ?? 0, 0);
    if (on) {
      const max = relay ? 67 : 85;
      assert.ok(perSecond.every((count) => relay ? count >= 4 && count <= 7 : count >= 6 && count <= 10));
      assert.ok(received <= max && draws <= received && received - draws <= 1, "at most one reply render per batch, not per token");
      assert.ok(wire.pushes - before.pushes + wire.syncs - before.syncs <= max + 1, "bound all deliveries including progress");
      assert.ok(updates <= max + 1 && selections <= max * 4 + 2);
      const bytes = wire.receivedBytes - before.receivedBytes;
      const budget = otherWork ? (relay ? 48_000 : 65_000) : (relay ? 18_000 : 25_000);
      assert.ok(bytes < budget, "avoid repeating unchanged part versions, received " + bytes);
      assert.ok(lexed < 5_000, "plain text lexer work should stay proportional to the answer, got " + lexed);
    } else {
      assert.equal(received, 0);
      assert.equal(draws, 0);
      assert.equal(updates, 0);
    }
    await act(() => advance(1000));
    await act(() => advance(100));
    if (on) {
      assert.equal(additions.map((part) => part.add).join(""), "word ".repeat(500), "each byte crossed the link once");
      assert.equal(useApp.getState().texts[mine.id]?.stream, backend.state.streams[mine.id]);
    }
    const reply = backend.state.streams[mine.id];
    delete backend.state.streams[mine.id];
    mine.messages.push({ role: "assistant", text: reply });
    backend.changed();
    await act(() => advance(100));
    assert.equal(useApp.getState().chats[mine.id]?.messages.at(-1)?.text, reply);
    const quiet = wire.syncs + wire.pushes;
    await act(() => advance(10_000));
    assert.equal(wire.syncs + wire.pushes, quiet, "the finished turn leaves the connection quiet");
  });
}


test("Ripple runs without JS step timers and leaves no pending pass after the reply", async (t) => {
  const { backend, mine, start, advance, timers } = await setup(t);
  backend.state.streams[mine.id] = "Ready ";
  backend.changed();
  await start();
  await act(() => advance(100));
  const screen = await mount(el(WorkingChat, { chatId: mine.id }));
  t.after(screen.unmount);
  await act(async () => {
    for (const view of screen.root.root.findAll((node) => node.type === "View" && typeof node.props.onLayout === "function")) {
      view.props.onLayout({ nativeEvent: { layout: { width: 120 } } });
    }
  });
  assert.ok(!timers.snapshot().active.includes("ui/shimmerSteps.ts"));
  assert.ok(!timers.snapshot().active.includes("shared/ripple.ts"));
  assert.ok(!timers.snapshot().active.includes("ui/chatMotion.tsx"), "no JS timer while the native pass is in motion");
  assert.ok(!timers.snapshot().active.includes("features/chat/useElapsedClock.ts"));
  // The reply lands and the turn ends: the footer unmounts and releases the native pass.
  delete backend.state.streams[mine.id];
  mine.messages.push({ role: "assistant", text: "Ready." });
  backend.changed();
  await act(() => advance(200));
  timers.reset();
  for (let n = 0; n < 500; n++) await act(() => advance(20));
  const { fired, active } = timers.snapshot();
  t.diagnostic(JSON.stringify({ shimmerTicksAfter: fired["ui/shimmerSteps.ts"] ?? 0, clockTicksAfter: fired["features/chat/useElapsedClock.ts"] ?? 0 }));
  assert.equal(fired["ui/shimmerSteps.ts"] ?? 0, 0);
  assert.equal(fired["features/chat/useElapsedClock.ts"] ?? 0, 0);
  assert.equal(fired["shared/ripple.ts"] ?? 0, 0);
  assert.deepEqual(active, ["link/client.ts", "ui/avatarRest.ts"]);
});

test("a phone with an older computer streams supported direct appends or asks for the whole reply", () => {
  const appends = ["stream-appends-v1"];
  assert.equal(prefs.textMode(true, "direct", appends), "live");
  assert.equal(prefs.textMode(true, "relay", appends), "whole");
  assert.equal(prefs.textMode(true, "direct", []), "whole");
  assert.equal(prefs.textMode(true, "direct"), "whole");
  assert.equal(prefs.textMode(false, "direct", appends), "whole");
});

test("working dots stop with the avatar when a selected face becomes a still row", async t => {
  setLedgerEnabled(true);
  t.after(() => { resetLedger(); setLedgerEnabled(undefined); });
  const face = (animated?: boolean, still?: boolean) => el(BotAvatar, { size: 56, state: "working", animated, still });
  const screen = await mount(face(true));
  t.after(screen.unmount);
  const loops = () => ledgerSnapshot().active.map(entry => entry.owner);
  assert.ok(loops().includes("BotAvatar:dots"));
  for (const row of [face(false), face(), face(true, true)]) {
    await act(async () => screen.root.update(row));
    assert.deepEqual(loops(), []);
  }
  await act(async () => screen.root.update(face(true)));
  assert.equal(loops().filter(owner => owner === "BotAvatar:dots").length, 1);
});
