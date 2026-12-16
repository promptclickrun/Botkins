// WorkflowActionCard mounts with React Compiler enabled across open, rich-cards-off, dispatched, and dismissed states.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import type { WorkflowActionCard as ActionCardData } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";
import { decisionKit } from "./decision-kit";
import { workflowSurface } from "../../desktop/src/shared/messageSurfaces";

type Calls = {
  cardActions: unknown[][];
  openedLinks: string[];
  openedChats: string[];
};

function loadCard(calls: Calls, you: { kind: "owner" } | { kind: "member"; memberId: string } = { kind: "owner" }) {
  const imports = {
    "lucide-react-native": new Proxy({}, { get: (_, name) => String(name) }),
    "./WalletPanel": { WalletPanel: "WalletPanel" },
    "./PlanReview": {},
    "@/ui/HtmlFrame": { HtmlFrame: "HtmlFrame" },
    "@/features/voice/native": {},
    "@/state/store": { useApp: () => true },
    "expo-clipboard": {},
    "react-native-svg": {},
    "react-native": {
      StyleSheet: { hairlineWidth: 1 },
      View: "View",
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    "@/state/hooks": {
      usePart: (part: string) => part === "meta" ? { you } : [],
      useBots: () => [],
    },
    "@/state/link": {
      chatCardAction: (...args: unknown[]) => {
        calls.cardActions.push(args);
        return Promise.resolve({ card: {}, dispatchedChatId: "chat-new" });
      },
    },
    "@/ui/LinkHold": {
      openLink: (url: string) => calls.openedLinks.push(url),
    },
    "@/ui": {
      ...decisionKit(),
      Badge: "Badge",
      Button: "Button",
      T: "T",
      Tap: "Tap",
      radius: { sm: 8, lg: 14 },
      space: { xs: 4, sm: 8, md: 12, lg: 16 },
      useTheme: () => ({
        colors: {
          surface: "#1a1a1a",
          sunken: "#111111",
          line: "#333333",
          accent: "#3b82f6",
          warning: "#f59e0b",
          muted: "#888888",
          danger: "#ef4444",
        },
      }),
    },
    "./navigate": {
      openChat: (id: string) => calls.openedChats.push(id),
    },
  };
  return phoneModule("../src/features/chat/WorkflowActionCard", {
    ...imports, "./A2uiSurface": phoneModule("../src/features/chat/A2uiSurface", imports),
  }) as {
    WorkflowActionCard: (props: {
      chatId: string;
      card: ActionCardData;
      rich: boolean;
      onOpenChat?: (chatId: string) => void;
    }) => ReturnType<typeof el>;
  };
}

function makeCard(overrides: Partial<ActionCardData> = {}): ActionCardData {
  return {
    id: "ac-1",
    title: "Botkins #336: Mobile parity for channel configuration",
    subtitle: "[promptclickrun/Botkins#336](https://github.com/promptclickrun/Botkins/issues/336)",
    needsYou: true,
    blocks: [
      { type: "badges", items: [{ label: "Priority: P1", tone: "warning" }, { label: "Feature", tone: "accent" }] },
      { type: "markdown", text: "Needs a quick decision on mobile step config layout." },
    ],
    link: { label: "View GitHub comment", url: "https://github.com/promptclickrun/Botkins/issues/336#issuecomment-1" },
    dispatch: {
      botId: "bot-alfie",
      botName: "Alfie",
      chatTitle: "Botkins #336: Mobile parity for channel configuration",
      prompt: "Work on #336",
    },
    state: "open",
    ...overrides,
  };
}

const links = ["promptclickrun/Botkins#336", "View GitHub comment"];

test("workflow events require the original chat, surface, control and open owner card", async () => {
  const actions: string[] = [];
  const frames: string[] = [];
  const options = {
    chatId: "chat-1", readOnly: false, act: async (name: string) => actions.push(name),
    openFrame: ({ frame }: { frame: string }) => frames.push(frame),
  };
  const { surface, onAction } = workflowSurface(makeCard(), options);
  const event = { surfaceId: surface.surfaceId, sourceComponentId: "root:approve", name: "dispatch" };
  await assert.rejects(onAction("other", event));
  await assert.rejects(onAction("chat-1", { ...event, surfaceId: "other" }));
  await assert.rejects(onAction("chat-1", { ...event, name: "dismiss" }));
  await assert.rejects(workflowSurface(makeCard(), { ...options, readOnly: true }).onAction("chat-1", event));
  await assert.rejects(workflowSurface(makeCard({ dispatch: undefined }), options).onAction("chat-1", event));
  const history = workflowSurface(makeCard({ state: "dismissed", blocks: [{ type: "html", frame: "saved", height: 300 }] }), options);
  await assert.rejects(history.onAction("chat-1", event));
  const sourceComponentId = history.surface.components.find(c => c.component === "Button" && c.variant === "primary")!.id;
  await history.onAction("chat-1", { ...event, name: "open_frame", sourceComponentId });
  assert.deepEqual(frames, ["saved"]);
  assert.deepEqual(actions, []);
});

test("a dismissal alone does not turn a workflow update into an approval", async t => {
  const calls: Calls = { cardActions: [], openedLinks: [], openedChats: [] };
  const { WorkflowActionCard } = loadCard(calls);
  const screen = await mount(el(WorkflowActionCard, { chatId: "chat-1", card: makeCard({ needsYou: true, dispatch: undefined }), rich: true }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  assert.equal(tree.findAllByType("Badge" as never)[0].props.label, "No input needed");
  assert.deepEqual(tree.findAllByType("Button" as never).map(b => b.props.title), [...links, "Dismiss"]);
  await act(async () => tree.findByProps({ title: "Dismiss" }).props.onPress());
  assert.deepEqual(calls.cardActions, [["chat-1", "ac-1", "dismiss"]]);
});

test("WorkflowActionCard renders needs-you badge, Dispatch/Dismiss buttons, and calls chatCardAction", async (t) => {
  const calls: Calls = { cardActions: [], openedLinks: [], openedChats: [] };
  const { WorkflowActionCard } = loadCard(calls);

  const screen = await mount(el(WorkflowActionCard, { chatId: "chat-1", card: makeCard(), rich: true }));
  t.after(screen.unmount);

  const tree = screen.root.root;
  assert.deepEqual(calls.cardActions, []);
  const badges = tree.findAllByType("Badge" as never);
  assert.ok(badges.some(b => b.props.label === "Needs your direction"));
  assert.ok(badges.some(b => b.props.label === "Priority: P1"));

  // Buttons: Dispatch to Alfie + Dismiss
  const buttons = tree.findAllByType("Button" as never);
  assert.deepEqual(
    buttons.map((b) => b.props.title),
    [...links, "Dispatch to Alfie", "Dismiss"],
  );

  // Pressing Dispatch invokes chatCardAction("chat-1", "ac-1", "dispatch")
  await act(async () => {
    tree.findByProps({ title: "Dispatch to Alfie" }).props.onPress();
  });
  assert.deepEqual(calls.cardActions[0], ["chat-1", "ac-1", "dispatch"]);

  assert.ok(!tree.findAllByType("Button" as never).some(b => b.props.title === "Dismiss"));

  // Pressing link opens external URL
  await act(async () => tree.findByProps({ title: makeCard().link!.label }).props.onPress());
  assert.deepEqual(calls.openedLinks, ["https://github.com/promptclickrun/Botkins/issues/336#issuecomment-1"]);
});

test("WorkflowActionCard with rich=false (rich cards off) still shows badge, summary, and Dispatch/Dismiss buttons", async (t) => {
  const calls: Calls = { cardActions: [], openedLinks: [], openedChats: [] };
  const { WorkflowActionCard } = loadCard(calls);

  const screen = await mount(
    el(WorkflowActionCard, { chatId: "chat-1", card: makeCard({ needsYou: false }), rich: false }),
  );
  t.after(screen.unmount);

  const tree = screen.root.root;
  const badges = tree.findAllByType("Badge" as never);
  assert.equal(badges[0].props.label, "No input needed");
  assert.ok(badges.some(b => b.props.label === "Priority: P1"));

  // Action buttons are still present
  const buttons = tree.findAllByType("Button" as never);
  assert.deepEqual(
    buttons.map((b) => b.props.title),
    [...links, "Dispatch to Alfie", "Dismiss"],
  );
  await act(async () => tree.findByProps({ title: "Dismiss" }).props.onPress());
  assert.deepEqual(calls.cardActions, [["chat-1", "ac-1", "dismiss"]]);
});

test("WorkflowActionCard shows Dispatched state with Open chat link and collapsed Dismissed state", async (t) => {
  const calls: Calls = { cardActions: [], openedLinks: [], openedChats: [] };
  const { WorkflowActionCard } = loadCard(calls);

  const openedViaProp: string[] = [];
  const dispatchedScreen = await mount(
    el(WorkflowActionCard, {
      chatId: "chat-1",
      card: makeCard({
        state: "dispatched",
        dispatchedChatId: "chat-spawned-42",
        dispatchedBotName: "Alfie",
      }),
      rich: true,
      onOpenChat: (id) => openedViaProp.push(id),
    }),
  );
  t.after(dispatchedScreen.unmount);

  const dTree = dispatchedScreen.root.root;
  assert.ok(dTree.findAllByType("T" as never).some(t => t.props.children === "Dispatched to Alfie"));
  const dButtons = dTree.findAllByType("Button" as never);
  assert.deepEqual(
    dButtons.map((b) => b.props.title),
    [...links, "Open chat"],
  );
  await act(async () => dTree.findByProps({ title: "Open chat" }).props.onPress());
  assert.deepEqual(openedViaProp, ["chat-spawned-42"]);

  // Dismissed state collapses details and hides action buttons until expanded
  const dismissedScreen = await mount(
    el(WorkflowActionCard, {
      chatId: "chat-1",
      card: makeCard({ state: "dismissed" }),
      rich: true,
    }),
  );
  t.after(dismissedScreen.unmount);

  const xTree = dismissedScreen.root.root;
  assert.equal(xTree.findAllByType("Button" as never).length, 0);
  assert.equal(xTree.findAllByType("Badge" as never)[0].props.label, "Dismissed");

  // Expanding a dismissed card reveals its Blocks
  const toggle = xTree.findByProps({ accessibilityLabel: "Show surface" });
  await act(async () => {
    toggle.props.onPress();
  });
  assert.ok(xTree.findAllByType("Badge" as never).some(b => b.props.label === "Priority: P1"));
  assert.deepEqual(calls.cardActions, []);
});

test("WorkflowActionCard hides Dispatch/Dismiss buttons for non-owner team members", async (t) => {
  const calls: Calls = { cardActions: [], openedLinks: [], openedChats: [] };
  const { WorkflowActionCard } = loadCard(calls, { kind: "member", memberId: "m-2" });

  const screen = await mount(el(WorkflowActionCard, { chatId: "chat-1", card: makeCard(), rich: true }));
  t.after(screen.unmount);

  assert.deepEqual(screen.root.root.findAllByType("Button" as never).map(b => b.props.title), links);
});
