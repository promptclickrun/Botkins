import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement as el, createContext } from "react";
import { mount, phoneModule } from "./render-phone";
import { InlineTagsContext } from "../src/ui/inlineTags";

test("a person's rich message keeps tag, file, link and code actions, with readable tables and a literal plain mode", async (t) => {
  const opened: string[] = [];
  const theme = {
    type: new Proxy({}, { get: () => ({ fontSize: 16, lineHeight: 22 }) }),
    colors: { ink: "paper", surface: "page", accentText: "link" },
  };
  const { Markdown } = phoneModule("../src/ui/Markdown", {
    "expo-clipboard": {},
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "react-native": { Text: "Text", View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 1 } },
    "@/state/chatPrefs": { useChatPrefs: (fn: Function) => fn({ highlight: false, wrapCode: true }) },
    "./LinkHold": {
      MessageLink: createContext((url: string) => opened.push(url)),
      LinkHold: createContext(null),
      linkPress: (_: unknown, _href: string, onPress: Function) => ({ onPress }),
    },
    "./highlight": { codePalette: () => () => ({}) },
    "./haptics": {},
    "./Tap": { Tap: "Tap" },
    "./theme": { useTheme: () => theme, radius: {}, space: {} },
  });
  const text =
    "# Plan\n\n- **@Pip**\n- **#Roadmap**\n- [site](https://example.org)\n\n> ~~old~~\n\n`/work/a.md`\n\n| Head |\n| --- |\n| Data |\n\n```ts\n**literal**\n```";
  const tags = {
    find: (s: string) => (s === "@Pip" ? [{ start: 0, end: 4, target: 1 }] : []),
    draw: (_: unknown, s: string, key: string) => el("Tag", { key }, s),
    selected: () => ({}),
  };
  const paths = { has: (s: string) => s === "/work/a.md", open: (s: string) => opened.push(s), find: () => [] };
  const screen = await mount(
    el(InlineTagsContext.Provider, { value: tags }, el(Markdown, { user: true, text, paths, color: "bubbleInk", promptTags: ["#Roadmap"], tagAction: (label: string) => () => opened.push(label) })),
  );
  t.after(screen.unmount);
  const root = screen.root.root;
  assert.equal(root.findByProps({ accessibilityRole: "header" }).children[0], "Plan");
  assert.equal(root.findByType("Tag" as never).children[0], "@Pip");
  for (const link of root.findAllByProps({ accessibilityRole: "link" })) link.props.onPress();
  assert.deepEqual(opened, ["#Roadmap", "https://example.org", "/work/a.md"]);
  assert.ok(root.findByProps({ accessibilityLabel: "Copy code" }));
  const data = root.findAll((n) => n.type === ("Text" as never) && n.children.includes("Data"))[0];
  assert.equal(data.props.style[0].color, "paper");
  const plain = await mount(el(Markdown, { user: true, text, plain: true }));
  t.after(plain.unmount);
  assert.equal(plain.root.root.findByType("Text" as never).children.join(""), text);
});
