import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el, useImperativeHandle, type ComponentProps } from "react";
import type PlanDocument from "../src/features/chat/PlanDocument.dom";
import { mount, phoneModule } from "./render-phone";

const markdown = '# Orchard\n\n## Harvest\n\nCheck `apple` crates, "quotes", C:\\fruit, 25% and café 🍎.\n\n| Fruit | Count |\n| --- | --- |\n| Honeycrisp | 18 |';
const reply = (text = markdown) => ({ route: "plan", planDocument: { markdown: text, revision: 1, accepted: false, editable: true } });

async function open(t: TestContext, read = async () => reply(), recovery?: string) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const warnings: unknown[][] = [];
  t.mock.method(console, "warn", (...args) => warnings.push(args));
  const files: string[] = [];
  let confirmDiscard: (() => void) | undefined;
  const { PlanReaderHost, PlanReview } = phoneModule("../src/features/chat/PlanReview", {
    "react-native": { View: "View", ScrollView: "ScrollView", Modal: "Modal", StyleSheet: { create: (x: object) => x },
      Alert: { alert: (_: string, __: string, actions: { style: string; onPress: () => void }[]) => {
        confirmDiscard = actions.find(a => a.style === "destructive")?.onPress;
      } } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    "lucide-react-native": new Proxy({}, { get: (_, k) => String(k) }),
    "./PlanDocument.dom": { __esModule: true, default: "Document" }, "./ChatGoalSheet": {},
    "@/state/files": { downloadMarkdown: ({ text }: { text: string }) => files.push(text) },
    "@/state/store": { useApp: { getState: () => ({ synced: true }) }, showToast: assert.fail },
    "@/state/planDrafts": { planDraft: () => ({ read: () => recovery, write: (text?: string) => { recovery = text; } }) },
    "@/state/link": { chatPlanAction: read },
    "@/ui": { InlineCard: "Card", Tap: "Tap", T: "T", Button: "Button", IconButton: "IconButton", space: { md: 12 }, radius: {},
      useTheme: () => ({ colors: {}, type: { body: { fontSize: 16 } } }) },
  });
  const screen = await mount(el(PlanReaderHost, { chatId: "c", serverId: "h", scope: "s", owner: true, online: true, available: 500 },
    el(PlanReview, { chatId: "c", surface: { surfaceId: "p" }, plan: { status: "draft", revision: 1, title: "Draft", sections: [] } })));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const press = (props: object) => act(async () => tree.findByProps(props).props.onPress());
  await press({ accessibilityLabel: "Read Plan" });
  return { tree, press, files, warnings, draft: () => recovery, discard: () => act(async () => confirmDiscard!()),
    doc: () => tree.findByType("Document" as never).props,
    tick: () => act(async () => { t.mock.timers.tick(30_000); }),
    text: () => tree.findAllByType("T" as never).map(node => node.children.join("")).join("\n"),
  };
}

async function bootWebView(t: TestContext, { dom, ref, ...props }: ComponentProps<typeof PlanDocument>) {
  // react-native-webview 14 embeds this JSON in a JS template literal before Expo parses it.
  const boot = JSON.stringify(props);
  assert.doesNotMatch(boot, /[\\`]|\$\{/, "initial props must survive the native template literal unchanged");
  const { Editor } = require("@tiptap/core");
  let parsed: string | undefined;
  const { default: Document } = phoneModule("../src/features/chat/PlanDocument.dom", {
    "expo/dom": { useDOMImperativeHandle: useImperativeHandle },
    "@tiptap/core": { Editor: class extends Editor {
      constructor(options: object) { super({ ...options, element: null }); parsed = this.getMarkdown(); }
    } },
  }, "web");
  const handle = { current: null as { download: () => void } | null };
  let exported: string | undefined;
  const web = await mount(el(Document, { ...props, ...JSON.parse(boot), ref: handle, onRequest: async (_: string, body: string) => { exported = body; } }),
    { createNodeMock: () => ({}) });
  t.after(web.unmount);
  return { tree: web.root.root, parsed, download() { handle.current!.download(); return exported; } };
}

test("source editing keeps Windows line endings in a draft and clears it when the edit is undone", async t => {
  const original = "---\r\ntitle: Notes\r\n---\r\n";
  const { doc, draft, tick } = await open(t, async () => reply(original), original + "Edited");
  const { tree } = await bootWebView(t, { ...doc(), allowEmpty: true, label: "Notes.md" });
  const change = (value: string) => act(async () => tree.findByType("textarea").props.onChange({ target: { value } }));
  const normalized = original.replaceAll("\r\n", "\n");
  await change(normalized + "Latest");
  await tick();
  assert.equal(draft(), original + "Latest");
  await change(normalized);
  await tick();
  assert.equal(draft(), undefined);
});

test("the WebView boot payload round-trips multiline Markdown, table cells, code spans and recovered edits", async t => {
  const recovery = markdown + "\n\n## More `fruit`";
  const { doc, text } = await open(t, undefined, recovery);
  assert.equal(doc().dom.onShouldStartLoadWithRequest({ url: "file:///Botkins.app/www.bundle/test.html" }), true);
  const { parsed, download } = await bootWebView(t, doc());
  assert.doesNotMatch(text(), /Opening plan/);
  assert.match(parsed!, /## Harvest/);
  assert.match(parsed!, /`apple`/);
  assert.match(parsed!, /\| Honeycrisp\s+\| 18\s+\|/);
  assert.match(download()!, /## More `fruit`/);
});

test("an empty editor renders its unmodified source in native text, not a blank page", async t => {
  const source = "#  \n \n";
  const { doc, tree, warnings } = await open(t, async () => reply(source));
  await bootWebView(t, doc());
  assert.equal(tree.findByProps({ selectable: true }).children[0], source);
  assert.equal(tree.findAllByType("Document" as never).length, 0);
  assert.ok(warnings.length);
});

test("a stalled plan_read ends in a visible retry and ignores a late reply", async t => {
  const first = Promise.withResolvers<ReturnType<typeof reply>>();
  let calls = 0;
  const { tree, press, doc, tick, text } = await open(t, () => ++calls === 1 ? first.promise : Promise.resolve(reply()));
  await tick();
  assert.doesNotMatch(text(), /Opening plan/);
  assert.match(text(), /didn['’]t respond/i);
  assert.ok(tree.findByProps({ accessibilityRole: "alert" }));
  await press({ title: "Try again" });
  assert.equal(calls, 2);
  await act(async () => doc().onReady());
  const current = doc().source;
  await act(async () => first.resolve(reply("late")));
  await tick();
  assert.equal(doc().source, current);
  assert.doesNotMatch(text(), /Opening plan|late/);
});

test("silent DOM startup falls back to selectable saved Markdown, even after late ready", async t => {
  const { tree, doc, tick, text, files, warnings, press } = await open(t);
  const late = doc().onReady;
  await tick();
  await act(async () => late());
  assert.ok(text().includes(markdown));
  assert.doesNotMatch(text(), /Opening plan/);
  assert.equal(tree.findByProps({ selectable: true }).children[0], markdown);
  assert.equal(tree.findAllByType("Document" as never).length, 0);
  assert.ok(warnings.length && !JSON.stringify(warnings).includes("Honeycrisp"));
  await press({ label: "Download Markdown" });
  assert.deepEqual(files, [markdown]);
  await press({ label: "Close plan" });
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
});

test("an empty local edit cannot force the saved plan into a permanent fallback", async t => {
  const { doc, text, tree } = await open(t, undefined, "");
  await bootWebView(t, doc());
  assert.doesNotMatch(text(), /Opening plan|unsaved draft/);
  assert.equal(tree.findByProps({ title: "Edit" }).props.disabled, false);
});

test("a terminated WebView preserves the unsent edit and shows the saved plan", async t => {
  const { doc, draft, press, text, files } = await open(t);
  await act(async () => doc().onReady());
  await press({ title: "Edit" });
  await act(async () => doc().onDraft("unsaved"));
  await act(async () => doc().dom.onContentProcessDidTerminate());
  assert.equal(draft(), "unsaved");
  assert.ok(text().includes(markdown));
  assert.match(text(), /unsaved/);
  await press({ label: "Download Markdown" });
  assert.deepEqual(files, ["unsaved"]);
  await press({ label: "Close plan" });
  assert.equal(draft(), "unsaved");
});

test("an unreadable local draft can be copied or explicitly discarded without touching the saved plan", async t => {
  const { doc, draft, press, text, discard, tick } = await open(t, undefined, "Local notes");
  await act(async () => doc().dom.onError());
  assert.match(text(), /Local notes/);
  assert.ok(text().includes(markdown));
  await press({ title: "Discard draft" });
  assert.equal(draft(), "Local notes");
  await discard();
  assert.equal(draft(), undefined);
  await press({ accessibilityLabel: "Read Plan" });
  await act(async () => doc().onReady());
  await tick();
  assert.doesNotMatch(text(), /Opening plan|Local notes/);
  assert.equal(doc().editing, false);
});

test("a read failure leaves an actionable retry, and a late error after closing does nothing", async t => {
  const pending = Promise.withResolvers<ReturnType<typeof reply>>();
  let calls = 0;
  const { text, tree, press, tick } = await open(t, async () => {
    if (++calls === 1) throw new Error("Reconnect to read this plan.");
    return pending.promise;
  });
  assert.match(text(), /Reconnect/);
  await press({ title: "Try again" });
  await press({ label: "Close plan" });
  await act(async () => pending.reject(new Error("late failure")));
  await tick();
  assert.equal(tree.findAllByType("Modal" as never).length, 0);
  assert.doesNotMatch(text(), /late failure/);
});

test("an empty response is not a blank editor and does not replace a local draft", async t => {
  const { tree, text, draft, warnings } = await open(t, async () => reply(" \n"), "Local notes");
  assert.equal(tree.findAllByType("Document" as never).length, 0);
  assert.match(text(), /empty/i);
  assert.match(text(), /Local notes/);
  assert.equal(draft(), "Local notes");
  assert.ok(warnings.length && !JSON.stringify(warnings).includes("Local notes"));
});
