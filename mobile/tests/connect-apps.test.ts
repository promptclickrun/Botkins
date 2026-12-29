import assert from "node:assert/strict";
import { act, createElement as el } from "react";
import test from "node:test";
import { mount, phoneModule } from "./render-phone";

test("Connect apps uses live status, opens setup for new apps, and hands search to the Duo bar only when ready", async t => {
  const nav: unknown[] = [];
  let member = false;
  let canUse = true;
  let focused = true;
  let rail = false;
  const catalog = { entries: [
    { id: "work", name: "Work", description: "Plan projects", category: "notes", categoryName: "Notes", auth: "oauth", keys: [], added: true, signedIn: true },
    { id: "team", name: "Team", description: "Chat with work", category: "chat", categoryName: "Chat", auth: "oauth", keys: [], added: false },
    { id: "inbox", name: "Inbox", description: "Mail", category: "mail", categoryName: "Mail", auth: "mail", keys: [], added: false,
      accounts: [{ serverId: "another", serverName: "A private account", added: true, enabled: true, shared: false, mine: false }] },
  ] };
  const router = { push: (v: unknown) => nav.push(v), canGoBack: () => true, back: () => nav.push("back") };
  const { default: Apps } = phoneModule("../src/features/market/Apps", {
    "expo-router": { router, useIsFocused: () => focused, Stack: { Screen: ({ options }: any) => options.headerRight?.() ?? null } },
    "lucide-react-native": {}, "react-native": { ScrollView: "ScrollView", View: "View" },
    "@/features/chat/DuoWork": { DuoBar: "DuoBar" },
    "@/state/hooks": { useHostMember: () => member, useCan: () => canUse, usePart: () => ({}) },
    "@/ui": { Button: "Button", Chip: "Chip", Group: "Group", Glass: "Glass", IconButton: "IconButton", LiquidSearchField: "Search",
      Page: ({ pinned, children }: any) => el("Page", null, pinned, children), radius: {}, space: {}, T: "T", Tap: "Tap",
      useShape: () => ({ hasWorkRail: rail, viewport: { height: 678 } }), useTheme: () => ({ colors: {}, control: {} }) },
    "./art": { BrandIcon: "BrandIcon" },
    "./catalogParts": { SectionHead: "SectionHead", ComposioRow: "ComposioRow", toolHref: (id: string) => id },
    "./data": { useMcpCatalog: () => ({ supported: true, allowed: true, accounts: true, catalog }) },
    "./parts": { RowSkeleton: "RowSkeleton" },
  });
  const view = await mount(el(Apps));
  t.after(view.unmount);
  const root = view.root.root;
  const ids = () => root.findAllByType("BrandIcon").map(item => item.props.id);
  const press = (accessibilityLabel: string) => act(() => root.findByProps({ accessibilityLabel }).props.onPress());
  assert.deepEqual(ids(), ["work", "team", "inbox"]);
  await press("Connect Team");
  assert.deepEqual(nav.pop(), { pathname: "/market/tool", params: { id: "team", add: "1" } });
  await press("1 connected app");
  assert.deepEqual(ids(), ["work"]);
  await press("Manage Work");
  assert.equal(nav.pop(), "work");
  await press("1 connected app");
  await act(() => root.findByProps({ label: "Notes" }).props.onPress());
  assert.deepEqual(ids(), ["work"]);
  await act(() => root.findByProps({ label: "All" }).props.onPress());

  member = true;
  canUse = false;
  rail = true;
  const refresh = () => act(() => view.root.update(el(Apps)));
  await refresh();
  assert.equal(root.findAllByProps({ accessibilityLabel: "Connect Team" }).length, 0);
  assert.doesNotMatch(JSON.stringify(view.root.toJSON()), /A private account/);
  await press("View Team");
  assert.equal(nav.pop(), "team");
  const bar = () => root.findByType("DuoBar").props;
  assert.equal(root.findAllByType("IconButton").length, 1);
  await act(() => bar().onReady(true));
  assert.equal(root.findAllByType("IconButton").length, 0);
  await act(() => bar().pick("search"));
  await act(() => root.findByType("Search").props.onChangeText("inbox"));
  assert.deepEqual(ids(), ["inbox"]);
  await act(() => bar().pick("close"));
  assert.equal(nav.pop(), "back");
  focused = false;
  await refresh();
  assert.equal(root.findAllByType("DuoBar").length, 0);
});
