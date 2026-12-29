import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement } from "react";
import * as formats from "../src/features/chat/exportMenu";
import { mount, phoneModule } from "./render-phone";

test("a sidebar thread opens its own chat and shares the Threads actions for its computer and role", async t => {
  const id = "rh~studio~recent";
  const chat = { id, title: "Weekly priorities", unread: true, count: 5, createdBy: "me" };
  const viewer = {
    live: true, personId: "me", view: true, viewChats: true, chat: true, manageChats: true, exportChats: true, deleteChats: true,
    capabilities: ["chat-sections-v1", "chat-export-v1", "chat-title-regeneration-v1"],
  };
  const calls: unknown[] = [];
  const record = (action: string) => (...args: unknown[]) => calls.push([action, ...args]);
  let confirm: () => void;
  let rename: (title: string) => void;
  let current = true;
  const link = {
    api: { setChatFlags: record("flags"), renameChat: record("rename"), deleteChat: record("delete"), "link.chats.setSection": record("move") },
    attempt: (work: unknown) => work, boundApi: () => ({ isCurrent: () => current }),
  };
  const rn = {
    View: "View", StyleSheet: { hairlineWidth: 0.5 },
    Alert: { alert(_title: string, _message: string, buttons: { style: string; onPress: () => void }[]) {
      confirm = buttons.find(button => button.style === "destructive")!.onPress;
    } },
  };
  const shared = { "react-native": rn, "@/state/link": link };
  const sectionMenus = phoneModule("../src/features/chat/sectionMenus", { ...shared, "expo-router": { router: {} } });
  const threadMenu = phoneModule("../src/features/chat/threadMenu", {
    ...shared, "./sectionMenus": sectionMenus, "./exportActions": { ...formats, exportChat: record("export") },
    "./titleActions": phoneModule("../src/features/chat/titleActions", { ...shared, "@/state/hooks": {}, "@/state/store": {} }),
  });
  const { SidebarThread } = phoneModule("../src/features/home/SidebarThread", {
    ...shared, "@/features/chat/threadMenu": threadMenu, "@/features/chat/navigate": { openChat: record("open") },
    "@/features/face/tokens": { FACE_TOUCH: 44 },
    "@/state/hooks": { usePart: () => [{ id: "rh~studio~work", name: "Work" }, { id: "other", name: "Other computer" }] },
    "@/ui": { T: "Text", Tap: "Tap", HoldMenu: "HoldMenu", Dot: "Dot", useTheme: () => ({ colors: {} }), tint: () => "gray", space: {},
      useTextPrompt: () => ({ ask: ({ onSubmit }: { onSubmit: typeof rename }) => { rename = onSubmit; } }) },
  });
  const row = (overrides = {}) => createElement(SidebarThread, { chat, viewer: { ...viewer, ...overrides }, first: true, last: false, close: record("close") });
  const screen = await mount(row());
  t.after(screen.unmount);
  const props = (type: string) => screen.root.root.findByType(type as never).props;
  const names = () => props("HoldMenu").actions.map((action: { id: string }) => action.id);
  const pick = (event: string) => props("HoldMenu").onPressAction({ nativeEvent: { event } });
  assert.equal(props("Text").numberOfLines, 1);
  assert.equal(props("Tap").accessibilityLabel, "Weekly priorities, unread");
  assert.equal(props("Dot").size, 7);
  assert.deepEqual(names(), ["pin", "section", "unread", "rename", "regenerate-title", "export", "archive", "delete"]);
  assert.deepEqual(props("HoldMenu").actions[1].subactions.map((item: { id: string }) => item.id), ["section:rh~studio~work", "section:none", "section:new"]);
  pick("pin");
  pick("section:rh~studio~work");
  pick("section:other");
  props("Tap").onAccessibilityAction({ nativeEvent: { actionName: "unread" } });
  pick("export:md");
  pick("rename");
  rename!("Tomorrow");
  pick("archive");
  pick("delete");
  assert.deepEqual(calls, [
    ["flags", id, { pinned: true }], ["move", id, "rh~studio~work"], ["flags", id, { unread: false }],
    ["export", id, "md"], ["rename", id, "Tomorrow"], ["flags", id, { archived: true }],
  ]);
  current = false;
  confirm!();
  assert.equal(calls.length, 6, "a change of computer cancels a pending delete");
  current = true;
  pick("delete");
  confirm!();
  assert.deepEqual(calls.pop(), ["delete", id]);
  await act(async () => screen.root.update(row({ personId: "guest", capabilities: [] })));
  assert.deepEqual(names(), ["pin", "unread", "archive"]);
  await act(async () => screen.root.update(row({ chat: false, exportChats: false })));
  assert.deepEqual(names(), ["unread"]);
  pick("delete");
  pick("pin");
  assert.equal(calls.length, 6);
  await act(async () => screen.root.update(row({ live: false })));
  assert.equal(screen.root.root.findAllByType("HoldMenu" as never).length, 0);
  props("Tap").onPress();
  assert.deepEqual(calls.slice(6), [["close"], ["open", id]]);
});
