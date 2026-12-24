// Markdown in a list that mounts and unmounts its rows (src/ui/Markdown.tsx): a finished message is
// parsed once however often its row comes back, a long code block is colored only as far as it
// shows and never while the row is first drawn, and a table is drawn once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el, Profiler } from "react";
import hljs from "highlight.js/lib/core";
import { Marked } from "marked";
import { MARKDOWN_PARSE_LIMIT, markdownParseCacheSize } from "../src/ui/markdownCache";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { mount, phoneModule } from "./render-phone";

const native = { Text: "Text", View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 }, Platform: { OS: "ios" } };
let lexed = 0;
class CountedMarked extends Marked {
  lexer(text: string, options?: Parameters<Marked["lexer"]>[1]) {
    lexed += text.length;
    return super.lexer(text, options);
  }
}
// The real highlighter, counting what it is asked to color.
const colored: string[] = [];
const counted = new Proxy(hljs, {
  get(target, key) {
    if (key === "highlight") return (code: string, options: never) => {
      colored.push(code);
      return target.highlight(code, options);
    };
    return Reflect.get(target, key);
  },
});
const highlight = phoneModule("../src/ui/highlight", { "highlight.js/lib/core": { __esModule: true, default: counted } });
const type = { callout: { fontSize: 16, lineHeight: 22 }, subhead: { fontSize: 15, lineHeight: 20 }, footnote: { fontSize: 13, lineHeight: 18 }, caption: { fontSize: 12 }, mono: { fontFamily: "mono" }, headline: {}, title3: {}, label: {} };
const colors = new Proxy({}, { get: (_target, key) => String(key) }) as Record<string, string>;
const openLink = () => {};
const { Markdown } = phoneModule("../src/ui/Markdown", {
  "expo-clipboard": { setStringAsync: async () => {} },
  "lucide-react-native": new Proxy({}, { get: (_target, key) => String(key) }),
  "react-native": native,
  marked: { Marked: CountedMarked },
  "@/state/chatPrefs": { useChatPrefs: (select: (prefs: { highlight: boolean; wrapCode: boolean }) => unknown) => select({ highlight: true, wrapCode: false }) },
  "./haptics": { haptic: { success() {}, select() {} } },
  "./highlight": highlight,
  "./Tap": { Tap: "Tap" },
  "./theme": { useTheme: () => ({ colors, type }), radius: { md: 14 }, space: { xs: 4, sm: 8, md: 12 } },
  "./LinkHold": { LinkHold: createContext(null), MessageLink: createContext(openLink), openLink, linkPress: (_hold: unknown, _url: string, open: () => void) => ({ onPress: open }) },
});
const lines = (text: string) => text.split("\n").length;
/** The text a tree shows, in order. */
function shown(node: unknown): string {
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(shown).join("");
  if (node && typeof node === "object" && "children" in node) return shown((node as { children: unknown }).children);
  return "";
}

test("card Markdown hands both web links and pictures to the card's navigation policy", async t => {
  const opened: string[] = [];
  const screen = await mount(el(Markdown, { text: "[Docs](https://docs.example/a) ![Photo](https://cdn.example/b)", onNavigate: (href: string) => opened.push(href) }));
  t.after(screen.unmount);
  for (const link of screen.root.root.findAllByProps({ accessibilityRole: "link" })) link.props.onPress();
  assert.deepEqual(opened, ["https://docs.example/a", "https://cdn.example/b"]);
});

test("sent prompt tags leave code alone and keep task and pull actions", async (t) => {
  const opened: string[] = [];
  const screen = await mount(el(Markdown, {
    text: "Ask @Pip for /alarm at 7. See #Launch and [#1 Fix](https://github.com/sample/app/pull/1) or `/alarm at`.",
    inline: true, promptTags: ["@Pip", "/alarm at", "#Launch", "#1 Fix"],
    tagAction: (label: string) => label === "#Launch" ? () => opened.push(label) : undefined,
  }));
  t.after(screen.unmount);
  assert.equal(shown(screen.root.toJSON()), "Ask @Pip for /alarm at 7. See #Launch and #1 Fix or /alarm at.");
  const tags = screen.root.root.findAll(n => n.props.style?.color === "accentText" && !n.props.style.backgroundColor);
  assert.deepEqual(tags.map(shown), ["@Pip", "/alarm at", "#Launch", "#1 Fix"]);
  tags[2].props.onPress();
  assert.deepEqual(opened, ["#Launch"]);
  assert.equal(tags[3].parent?.props.accessibilityRole, "link");
});

test("a finished message's Markdown is parsed once across unmount and remount, by its identity and text", async () => {
  const text = "# Title\n\nSome **bold** text with `code` and a [link](https://example.com).\n\n- one\n- two\n\nFootnote here.[^1]\n\n[^1]: The note.\n";
  lexed = 0;
  const first = await mount(el(Markdown, { text, cacheKey: "c1:m5" }));
  const once = lexed;
  assert.ok(once > 0);
  const drawn = JSON.stringify(first.root.toJSON());
  await first.unmount();
  const again = await mount(el(Markdown, { text, cacheKey: "c1:m5" }));
  assert.equal(lexed, once, "the row came back: nothing was parsed again");
  assert.equal(JSON.stringify(again.root.toJSON()), drawn, "and it is drawn the same");
  await again.unmount();

  // The message's text changed under the same identity: parsed again, once.
  const edited = await mount(el(Markdown, { text: text + "\nMore.", cacheKey: "c1:m5" }));
  const twice = lexed;
  assert.ok(twice > once);
  await edited.unmount();
  const editedAgain = await mount(el(Markdown, { text: text + "\nMore.", cacheKey: "c1:m5" }));
  assert.equal(lexed, twice);
  await editedAgain.unmount();

  // Without an identity (a card, a streaming reply) nothing is kept.
  const loose = await mount(el(Markdown, { text }));
  assert.ok(lexed > twice);
  await loose.unmount();
  const streaming = await mount(el(Markdown, { text, cacheKey: "c1:live", streaming: true }));
  const afterStream = lexed;
  await streaming.unmount();
  const streamingAgain = await mount(el(Markdown, { text, cacheKey: "c1:live", streaming: true }));
  assert.ok(lexed > afterStream, "a reply still arriving is parsed as it arrives");
  await streamingAgain.unmount();

  // The cache is bounded: old messages fall out.
  for (let n = 0; n < MARKDOWN_PARSE_LIMIT.entries + 40; n++) {
    const one = await mount(el(Markdown, { text: "Message " + n, cacheKey: "c2:m" + n }));
    await one.unmount();
  }
  assert.ok(markdownParseCacheSize().entries <= MARKDOWN_PARSE_LIMIT.entries);
  assert.ok(markdownParseCacheSize().chars <= MARKDOWN_PARSE_LIMIT.chars);
});

test("a 300-line code block is drawn plain first, colored only as far as it shows, and whole once it is opened", async (t) => {
  // Async act can yield to highlightLater's zero-delay timer. Hold it until we inspect each frame.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const flushHighlight = () => act(async () => t.mock.timers.tick(0));
  const code = Array.from({ length: 300 }, (_, i) => "const value" + i + " = " + i + ";").join("\n");
  const text = "Here it is:\n\n```ts\n" + code + "\n```\n";
  // Each line has one keyword. Count what the row painted, not just what the highlighter received.
  const coloredLines = (renderer: ReactTestRenderer) => renderer.root.findAll((node) =>
    node.type === ("Text" as never) && node.props.style?.color === "accent" && shown(node) === "const"
  ).length;
  colored.length = 0;
  // Mounted in one go, as a row scrolling into view is: its render, commit and effects, and no later turn.
  let renderer!: ReactTestRenderer;
  act(() => { renderer = create(el(Markdown, { text, cacheKey: "c1:m9" })); });
  const screen = { root: renderer, unmount: () => act(async () => renderer.unmount()) };
  assert.equal(colored.length, 0, "nothing is colored while the row is first drawn");
  assert.equal(coloredLines(screen.root), 0, "the preview starts plain");
  const first = shown(screen.root.toJSON());
  assert.ok(first.includes("const value29 = 29;") && !first.includes("const value30 = 30;"), "the first 30 lines show, as plain text");
  await flushHighlight();
  assert.equal(colored.length, 1, "colored once, after the row was drawn");
  assert.ok(lines(colored[0]) <= 30, "only the lines that show: " + lines(colored[0]));
  assert.equal(coloredLines(screen.root), 30, "the shown lines are colored now");
  assert.ok(!shown(screen.root.toJSON()).includes("const value30 = 30;"));

  // Opening it shows every line at once, plain past what was colored, and then colors the whole block.
  const open = screen.root.root.find((node) => node.type === ("Tap" as never) && node.props.accessibilityLabel === "Show all 300 lines");
  await act(async () => open.props.onPress());
  assert.ok(shown(screen.root.toJSON()).includes(code), "every line is there on the press frame");
  assert.equal(colored.length, 1, "and the press did not wait for the coloring");
  assert.equal(coloredLines(screen.root), 30, "only the preview is colored on the press frame");
  await flushHighlight();
  assert.equal(colored.length, 2);
  assert.equal(lines(colored[1]), 300);
  assert.equal(coloredLines(screen.root), 300, "the whole block is colored after the deferred work");
  await screen.unmount();

  // The row comes back: what was colored is kept, so it is colored at once and nothing is asked again.
  const back = await mount(el(Markdown, { text, cacheKey: "c1:m9" }));
  assert.equal(coloredLines(back.root), 30, "colored on its first frame");
  await flushHighlight();
  assert.equal(colored.length, 2, "nothing was colored again");
  await back.unmount();

  // A block still streaming (its fence open) is never colored.
  const open2 = await mount(el(Markdown, { text: "```ts\nconst a = 1;\nconst b", streaming: true }));
  await flushHighlight();
  assert.equal(colored.length, 2);
  await open2.unmount();
});

test("a table is drawn once when its width is known, and still fits when it is not", async () => {
  const text = "| Name | What it does |\n| :--- | ---: |\n| alpha | the first one |\n| beta | the second one, with more to say |\n";
  let commits = 0;
  const screen = await mount(el(Profiler, { id: "table", onRender: () => { commits++; } }, el(Markdown, { text, width: 320 })));
  const table = () => screen.root.root.find((node) => node.type === ("View" as never) && typeof node.props.onLayout === "function");
  assert.equal(commits, 1);
  assert.notEqual(table().props.style.opacity, 0, "shown on its first frame");
  const widths = () => screen.root.root.findAll((node) => node.type === ("View" as never) && typeof node.props.style?.width === "number" && node.props.style.paddingHorizontal === 8).slice(0, 2).map((node) => node.props.style.width as number);
  assert.ok(Math.abs(widths()[0] + widths()[1] - 319) < 1.5, "the columns share the width it was given: " + widths().join(" + "));
  // Its layout agrees: nothing is drawn again.
  await act(async () => table().props.onLayout({ nativeEvent: { layout: { width: 320 } } }));
  assert.equal(commits, 1, "one commit: the table was drawn once");
  // The width it was told was wrong (a pane being resized): it is drawn again to fit.
  await act(async () => table().props.onLayout({ nativeEvent: { layout: { width: 260 } } }));
  assert.equal(commits, 2);
  assert.ok(Math.abs(widths()[0] + widths()[1] - 259) < 1.5);
  await screen.unmount();

  // Nobody said how wide it is (a card): it waits for its layout, hidden, as before.
  const loose = await mount(el(Markdown, { text }));
  const hidden = loose.root.root.find((node) => node.type === ("View" as never) && typeof node.props.onLayout === "function");
  assert.equal(hidden.props.style.opacity, 0);
  await act(async () => hidden.props.onLayout({ nativeEvent: { layout: { width: 300 } } }));
  assert.equal(loose.root.root.find((node) => node.type === ("View" as never) && typeof node.props.onLayout === "function").props.style.opacity, 1);
  await loose.unmount();
});
