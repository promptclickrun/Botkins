import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type ReactNode } from "react";
import { pickFaceAction } from "../src/features/face/faceBar";
import { mount, phoneModule } from "./render-phone";

test("Wiki shares the section picker and export with the Duo bar only for editors", async (t) => {
  let member = false;
  let tree = { folders: ["notes", "notes/work"], pages: [{ path: "notes/day.md", title: "Day" }] };
  const events: string[] = [];
  const { default: Wiki } = phoneModule("../src/features/wiki/Wiki", {
    "react-native": { View: "View" }, "lucide-react-native": { Plus: "Plus" }, "@react-native-menu/menu": { MenuView: "MenuView" },
    "expo-router": {}, "@/features/chat/navigate": {}, "@/state/link": {}, "@/state/store": {},
    "@/state/hooks": { useMember: () => member, useCan: () => true },
    "./data": { useWikiTree: () => ({ tree }) },
    "./nav": { newPageIn: (path: string) => events.push("page:" + path), exportWiki: () => events.push("export") },
    "@/ui": {
      Page: ({ leading, actions }: Record<string, ReactNode>) => el("Header", null, leading, actions),
      PlainRows: { Provider: "Rows" }, IconButton: "IconButton", Tap: "Tap",
      useTheme: () => ({ colors: {} }), useTextPrompt: () => ({ ask: ({ title }: { title: string }) => events.push(title) }),
    },
  });
  const screen = await mount(el(Wiki));
  t.after(screen.unmount);
  const find = (type: string) => screen.root.root.findAllByType(type as never);
  const button = () => find("FaceMenuButton")[0]!.props;
  const pick = (id: string) => pickFaceAction(button().toolbar, id);
  const menu = () => find("MenuView").find((item) => item.props.title === "New page in");
  assert.deepEqual(menu()!.props.actions, button().toolbar[1].menu);
  assert.equal(find("IconButton").length, 1);
  await act(async () => button().onToolbarPlaced(true));
  assert.equal(menu(), undefined);
  assert.equal(find("IconButton").length, 0);
  for (const id of ["export", "add:in:notes", "add:in:removed", "add:section"]) pick(id);
  assert.deepEqual(events.splice(0), ["export", "page:notes", "New section"]);

  tree = { folders: [], pages: [] };
  await act(async () => screen.root.update(el(Wiki)));
  pick("export");
  pick("add");
  assert.deepEqual(events, ["page:"]);
  await act(async () => button().onToolbarPlaced(false));
  assert.equal(find("Tap").length, 1);
  member = true;
  await act(async () => screen.root.update(el(Wiki)));
  assert.deepEqual(button().toolbar, []);
  assert.equal(find("Tap").length, 0);
});
