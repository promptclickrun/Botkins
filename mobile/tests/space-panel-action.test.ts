import { test } from "node:test";
import assert from "node:assert/strict";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

test("Space offers Add panel after Options until the visible Duo rail takes over", async t => {
  let rail = false, can = true, focused = true;
  const space = { id: "launch", can: "edit" };
  const opens: string[] = [];
  const Page = phoneModule("../src/features/spaces/SpacePage", {
    "@react-native-menu/menu": { MenuView: "Menu" },
    expo: { requireNativeView: () => "Anchor" },
    "../../../modules/botkins-fold": { Fold: { hasWorkBar: () => true } },
    "expo-router": { useLocalSearchParams: () => ({ id: space.id }), router: {} },
    "@/features/face/FacePage": { FacePage: ({ actions, children }: any) => el("Page", null, actions, children) }, "@/features/bots/FaceScroll": { FaceScroll: "Scroll" },
    "@/data/botLook": {},
    "react-native": { View: "View" }, "react-native-safe-area-context": { useSafeAreaInsets: () => ({ bottom: 0 }) },
    "lucide-react-native": { Ellipsis: "Ellipsis" }, "@/state/hooks": { usePart: () => [], useBots: () => [], useCan: () => can },
    "@/state/ledger": {}, "@/state/link": {}, "@/state/store": { useApp: () => true },
    "@/state/useAppActive": { useAppActive: () => false },
    "@/ui": { T: "Text", IconButton: "IconButton", useOnShow: () => focused, useShape: () => ({ duo: rail, hasWorkRail: rail }), useTheme: () => ({ colors: {} }), useTextPrompt: () => ({}), space: {} },
    "../../../link-host/a2ui.mjs": { resolveAccessibleSpace: () => space },
    "./data": { useSpacesOn: () => true, useSpaces: () => [space], openNewPanel: (id: string) => opens.push(id) },
    "./logic": { spaceTitle: () => "Launch", whoCanOpen: () => "All", NOTIFY: [] }, "./SpaceView": { SpaceView: "Content" },
  }).default;
  const screen = await mount(el(Page));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const buttons = () => tree.findAllByType("IconButton" as never).filter(b => b.props.label === "Add panel");
  const update = () => act(async () => screen.root.update(el(Page)));
  assert.ok(buttons()[0]!.parent === tree.findByType("Menu" as never).parent);
  buttons()[0]!.props.onPress();
  rail = true; await update();
  const anchor = tree.findByType("Anchor" as never);
  assert.equal(buttons().length, 1);
  await act(async () => anchor.props.onWorkReady({ nativeEvent: { ready: true } }));
  assert.equal(buttons().length, 0);
  anchor.props.onWorkPress({ nativeEvent: { key: "add-panel" } });
  assert.deepEqual(opens, ["launch", "launch"]);
  focused = false; await update();
  assert.equal(tree.findAllByType("Anchor" as never).length, 0);
  focused = true; rail = false; await update();
  assert.equal(buttons().length, 1);
  rail = true; can = false; await update();
  assert.equal(buttons().length + tree.findAllByType("Anchor" as never).length, 0);
});
