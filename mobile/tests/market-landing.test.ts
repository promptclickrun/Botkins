import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { contrast, hsl } from "../src/data/marketColors";
import { botCover } from "../src/features/market/cover";
import { THEMES } from "../src/ui/themes";
import { mount, phoneModule } from "./render-phone";

const chief = { id: "bot/chief", name: "Chief of Staff", summary: "Plans tomorrow", starter: true, marketplaceName: "Botkins" };
const writer = { id: "writer", name: "Writing Partner", summary: "Drafts emails", builtIn: true };

function market() {
  const useViewer = create(() => ({ member: false, allowed: true, synced: true }));
  const opened: unknown[] = [];
  const ui = new Proxy({
    useShape: () => ({ left: 0, right: 70, margins: {}, viewport: { width: 430 } }),
    useTheme: () => ({ colors: {}, control: { field: 50 } }),
    useTabReady: () => true, useOnShow: () => true,
    radius: {}, space: { sm: 8, md: 12, xl: 20 },
    Page: ({ children, footer, ...props }) => el("Page", props, children, footer),
  }, { get: (obj, key) => key in obj ? obj[key] : String(key) });
  const imports = {
    "@/ui": ui,
    "@/ui/SearchDock": { SearchDock: ({ trailing, ...props }) => el("SearchDock", props, trailing) },
    "expo-router": { router: { push: route => opened.push(route) } },
    "expo-linear-gradient": { LinearGradient: "Gradient" },
    "react-native": { View: "View", ScrollView: "ScrollView" },
    "@react-native-menu/menu": { MenuView: "Menu" },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/state/hooks": { useCan: () => useViewer().allowed, useCapability: () => true, useHostCapability: () => true, useHostMember: () => useViewer().member },
    "@/state/store": { useApp: useViewer },
    "@/state/useAppActive": { useAppActive: shown => shown },
    "./data": {
      useTemplates: () => ({ supported: true, allowed: useViewer().allowed, value: [chief, writer] }),
      useMcpCatalog: () => ({ supported: true, allowed: useViewer().allowed, catalog: { entries: [] } }),
      useRecipes: () => ({ supported: true, allowed: useViewer().allowed, recipes: [{ id: "email", title: "Email report", author: {}, tags: [] }] }),
    },
    "./Recipes": { RecipeCard: "RecipeCard" },
    "./parts": {}, "./addons": { useAdded: () => [{ key: "app:notes", name: "Notes", state: "Sign-in isn't finished", tone: "warn" }], itemHref: item => "/market/item?key=" + item.key },
    "./art": { BotArt: "BotArt", useBotCover: () => ({ panel: ["one", "two"] }) },
  };
  const Market = phoneModule("../src/features/market/Market", {
    ...imports, "./catalogParts": phoneModule("../src/features/market/catalogParts", imports),
  }).default;
  return { Market, opened, useViewer };
}

test("Market keeps categories and search in reach, with separate details and setup actions", async t => {
  const { Market, opened, useViewer } = market();
  const screen = await mount(el(Market));
  t.after(screen.unmount);
  const root = screen.root.root;
  const stuck = root.findAllByType("Row")[0].props;
  assert.deepEqual([stuck.title, stuck.value], ["Notes", "Needs you"], "what needs the person leads");
  const categories = root.findByType("Menu").props;
  assert.ok(categories.actions.some(action => action.id === "personalities"));
  assert.equal(categories.actions.some(action => action.id === "skills"), false);
  categories.onPressAction({ nativeEvent: { event: "personalities" } });
  root.findAllByType("Tap").find(node => node.props.accessibilityLabel.includes(chief.name)).props.onPress();
  root.findByProps({ accessibilityLabel: "Add " + chief.name }).props.onPress();
  assert.deepEqual(opened, ["/market/personalities", "/market/agent?id=bot%2Fchief", { pathname: "/bot/new", params: { template: chief.id } }]);

  const search = value => act(async () => root.findByType("SearchDock").props.onChangeText(value));
  await search("email");
  assert.equal(root.findAllByType("BotArt").length, 0);
  assert.deepEqual(root.findAllByType("Row").map(row => row.props.title), [writer.name, "Email report"]);
  await search("report email");
  assert.ok(root.findAllByType("Row").some(row => row.props.title === "Email report"));
  // Composio is at the bottom of Apps: a search brings it up, under Apps, with no "No matches".
  await search("Composio");
  assert.deepEqual(root.findAllByType("Row").map(row => row.props.title), ["More apps through Composio"]);
  assert.deepEqual([root.findAllByType("EmptyState").length, root.findAll(node => node.props.title === "Apps" && node.type !== "Row").length > 0], [0, true]);
  root.findByType("Row").props.onPress();
  assert.equal(opened.pop(), "/market/composio");
  await search("");
  assert.equal(root.findAllByType("BotArt").length, 2);

  // The feeds remain cached while the person loses access.
  await act(async () => useViewer.setState({ member: true, allowed: false }));
  const restricted = root.findByType("Menu").props;
  assert.deepEqual(restricted.actions.map(item => item.id), ["added", "apps"]);
  restricted.onPressAction({ nativeEvent: { event: "hooks" } });
  assert.equal(opened.length, 3);
  await search("email");
  assert.equal(root.findAllByType("Row").length, 0);
  assert.equal(root.findAllByType("BotAvatar").length, 0);
  assert.equal(root.findByType("EmptyState").props.title, "No matches");
  await act(async () => useViewer.setState({ synced: false }));
  assert.equal(root.findByType("EmptyState").props.title, "Reconnect to finish searching");
  await act(async () => root.findByType("EmptyState").props.onAction());
  assert.equal(root.findByType("SearchDock").props.value, "");
});

test("a bot on the narrow shelf opens details and only Add opens setup", async t => {
  const { Market, opened } = market();
  const screen = await mount(el(Market));
  t.after(screen.unmount);
  const root = screen.root.root;
  const card = root.findAllByType("Tap").find(node => node.props.accessibilityLabel.includes(writer.name));
  assert.equal(card.parent.props.style.width, 156);
  card.props.onPress();
  assert.deepEqual(opened, ["/market/agent?id=writer"]);
  root.findByProps({ accessibilityLabel: "Add " + writer.name }).props.onPress();
  assert.deepEqual(opened, ["/market/agent?id=writer", { pathname: "/bot/new", params: { template: writer.id } }]);
});

test("the featured bot stays readable in every theme, even for custom Bloub colors", () => {
  for (const mode of ["light", "dark"] as const) for (const theme of THEMES) {
    const { surface, ink, ink2 } = theme[mode];
    for (let hue = 0; hue < 360; hue += 10) {
      const { panel } = botCover(hsl(hue, 80, 50), surface, mode === "dark");
      for (const stop of panel) for (const text of [ink, ink2]) {
        assert.ok(contrast(text, stop) >= 4.5, [theme.id, mode, hue, text, stop].join(" "));
      }
    }
  }
});
