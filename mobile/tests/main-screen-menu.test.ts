// Every main screen has Menu, never Back; pages inside one keep Back. On a Duo, Menu is in the Touch Bar.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

const src = resolve(__dirname, "../src");
const read = (file: string) => readFileSync(resolve(src, file), "utf8");

test("the main screens show Menu however they were opened, and only they do", () => {
  const pages = ["features/bots/BotsPage.tsx", "features/channels/ChannelsPage.tsx", "features/workflows/Flows.tsx"];
  for (const file of pages) assert.match(read(file), /<FacePage title="(Bots|Channels|Flows)" back=\{false\}/, file);
  const phone = "features/bots/PhoneBots.tsx";
  assert.match(read(phone), /<FacePage title="" back=\{false\} glassMenu/);
  pages.push(phone);
  for (const [file, title] of [["features/market/Market.tsx", "Marketplace"], ["features/wiki/Wiki.tsx", "Wiki"], ["features/settings/Settings.tsx", "Settings"]] as const) {
    assert.ok(read(file).includes(`<Page destination title="${title}" leading={<FaceMenuButton`) || read(file).includes(`<Page destination leading={<FaceMenuButton variant="soft" />} title="${title}"`), file);
    assert.equal(read(file).split(`title="${title}"`).length - 1, read(file).split("leading={<FaceMenuButton").length - 1, file + " in every state");
  }
  assert.ok(read("app/_layout.tsx").includes('<Stack.Screen name="settings/index" options={destination} />'), "Settings draws its own header");
  // A bot, a channel, a flow or a settings section is inside one of them: Back.
  // FaceConnecting is Home itself, before anything has synced.
  const others = (readdirSync(resolve(src, "features"), { recursive: true }) as string[]).map((file) => "features/" + file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".tsx") && !pages.includes(file) && file !== "features/face/FaceConnecting.tsx" && /<FacePage [^>]*back=\{false\}/.test(read(file)));
  assert.deepEqual(others, []);
});

test("Menu is in the header, or in the Touch Bar once the system has put it there", async (t) => {
  let shape = { hasWorkRail: false, viewport: { height: 678 } };
  let focused = true;
  const opened: string[] = [];
  let edge: { active: boolean; leading?: { label: string; open: () => void; drag: { travel: number } } } | undefined;
  const { FaceMenuButton } = phoneModule("../src/features/face/FaceMenuButton", {
    "expo-router": { useIsFocused: () => focused },
    "lucide-react-native": { Menu: "MenuIcon" }, "react-native": { Keyboard: { dismiss() {} } },
    "@/features/chat/DuoWork": { DuoBar: "DuoBar" }, "@/ui": { IconButton: "IconButton", useShape: () => shape, useEdgePaneRegistration: (slot: typeof edge) => { edge = slot; } },
    "./FaceMenu": { menuPanel: (onMenu?: (open: boolean) => void) => ({ onMenu }), useMenuTravel: () => 335 },
    "@/ui/PullPanel": {
      Pull: ({ panel, children }: { panel: () => object; children: (press: () => void) => unknown }) => children(() => opened.push("button: " + Object.keys(panel()).join())),
      usePullOpen: () => (_: object, from: { x: number; y: number }) => opened.push("bar: " + from.x + "," + from.y),
      useEdgeDrag: (_: () => object, travel: number) => ({ travel, begin: () => opened.push("edge: begin"), end: (opens: boolean) => opened.push("edge: " + opens) }),
      railButton: (_: object, index: number) => ({ x: 348, y: 628 - index * 52 }),
    },
  });
  const screen = await mount(el(FaceMenuButton));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const header = () => tree.findAllByType("IconButton" as never).filter((node) => node.props.label === "Menu");
  const bars = () => tree.findAllByType("DuoBar" as never);
  const bar = () => bars()[0]!.props;
  assert.deepEqual([header().length, bars().length], [1, 0], "no Touch Bar");
  await act(async () => header()[0]!.props.onPress());
  assert.deepEqual(opened.splice(0), ["button: onMenu"]);
  // The swipe from the edge brings in the same menu, as far as the menu is wide.
  assert.deepEqual([edge!.active, edge!.leading!.label, edge!.leading!.drag.travel], [true, "Menu", 335]);
  await act(async () => edge!.leading!.open());
  assert.deepEqual(opened.splice(0), ["edge: begin", "edge: true"]);

  shape = { hasWorkRail: true, viewport: { height: 678 } };
  await act(async () => screen.root.update(el(FaceMenuButton)));
  assert.deepEqual(bar().actions.map((item: { key: string; label: string; pinned: string }) => [item.key, item.label, item.pinned]), [["menu", "Menu", "yes"]]);
  assert.equal(header().length, 1, "until the system has it, the header keeps it");
  await act(async () => bar().onReady(true));
  assert.equal(header().length, 0, "never in both places");
  await act(async () => bar().pick("menu"));
  assert.deepEqual(opened.splice(0), ["bar: 348,628"], "the menu grows from the bar's side, at the bottom");

  // Another screen over this one has the bar to itself; coming back asks for the button again.
  focused = false;
  await act(async () => screen.root.update(el(FaceMenuButton)));
  assert.equal(bars().length, 0);
  assert.equal(edge!.active, false, "and the edge");
  focused = true;
  await act(async () => screen.root.update(el(FaceMenuButton)));
  assert.equal(bars().length, 1);
  // Unfolded to a posture without the bar.
  await act(async () => bar().onReady(true));
  shape = { hasWorkRail: false, viewport: { height: 951 } };
  await act(async () => screen.root.update(el(FaceMenuButton)));
  assert.equal(header().length, 1);

  // Settings shares the bar. Its actions stay on the page until the system accepts them.
  let placed = false;
  const settings = {
    toolbar: [
      { key: "close", label: "Close settings", symbol: "xmark", run: () => opened.push("closed") },
      { key: "search", label: "Search settings", symbol: "magnifyingglass", run: () => opened.push("search") },
    ],
    onToolbarPlaced: (on: boolean) => { placed = on; },
  };
  await act(async () => screen.root.update(el(FaceMenuButton, settings)));
  assert.equal(placed, false);
  shape = { hasWorkRail: true, viewport: { height: 678 } };
  await act(async () => screen.root.update(el(FaceMenuButton, settings)));
  assert.deepEqual(bar().actions.map((item: { key: string }) => item.key), ["close", "search", "menu"]);
  await act(async () => bar().onReady(false));
  assert.equal(placed, false);
  await act(async () => bar().onReady(true));
  assert.equal(placed, true);
  await act(async () => bar().pick("search"));
  await act(async () => bar().pick("close"));
  assert.deepEqual(opened.splice(0), ["search", "closed"]);
  await act(async () => bar().onReady(false));
  assert.equal(placed, false);
});
