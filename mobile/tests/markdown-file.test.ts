import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

type Call = { serverId: string; method: string; args: unknown[] };
const SCOPED = "rh~h2~/notes/a.md";

function files() {
  const calls: Call[] = [];
  const pairing = { serverId: "h1" };
  const mod = phoneModule("../src/state/markdownFiles", {
    "@/link/crypto": { unb64u: (text: string) => Buffer.from(text, "base64") },
    "./link": { hostView: () => ({ link: "online", parts: { meta: { capabilities: ["markdown-files-v1"] } } }), callHost: async (serverId: string, method: string, ...args: unknown[]) => {
      calls.push({ serverId, method, args });
      return method === "artifacts.read" ? { data: Buffer.from("rh~h3~x").toString("base64"), offset: 0, nextOffset: null, artifact: { version: "v1" } } : { version: "v2" };
    } },
    "./store": { useApp: { getState: () => ({ pairing, synced: true }) } },
  });
  return { mod, calls, pairing };
}

test("a Markdown file is read and saved on the host its id names, with the id that host uses", async () => {
  const { mod, calls, pairing } = files();
  const target = mod.markdownTarget(SCOPED);
  const read = await mod.readMarkdownArtifact(target, () => true);
  assert.equal(read.markdown, "rh~h3~x");
  await mod.saveMarkdownArtifact(target, read.version, read.markdown);
  assert.deepEqual(calls.map(c => [c.serverId, c.method, c.args[0]]), [["h2", "artifacts.read", "/notes/a.md"], ["h2", "artifacts.saveMarkdown", "/notes/a.md"]]);
  assert.deepEqual(calls[0]!.args[1], { offset: 0, length: 512 * 1024 });
  assert.deepEqual(calls[1]!.args[1], { version: "v1", markdown: read.markdown });
  const local = mod.markdownTarget("/plain.md");
  await mod.readMarkdownArtifact(local, () => true);
  assert.equal(calls[2]!.serverId, "h1");
  pairing.serverId = "h2";
  await assert.rejects(mod.saveMarkdownArtifact(local, read.version, "saved elsewhere"), /original computer/);
  assert.equal(calls.length, 3);
});

test("iOS waits for the file to finish writing before offering its URL to the share sheet", async () => {
  const writes = Promise.withResolvers<void>();
  const shares: object[] = [];
  const mod = phoneModule("../src/state/files", {
    "react-native": { Platform: { OS: "ios" }, Share: { share: async (input: object) => { shares.push(input); return { action: "shared" }; } } },
    "expo-file-system": { Paths: { cache: "file:///cache" }, Directory: class { create() {} }, File: class {
      uri: string;
      constructor(_: unknown, name: string) { this.uri = "file:///cache/" + name; }
      create() {}
      write(text: string) { assert.equal(text, "# My edits"); return writes.promise; }
    } },
    "./store": {},
  });
  const result = mod.downloadMarkdown({ name: "Notes.md", text: "# My edits" });
  assert.deepEqual(shares, []);
  writes.resolve();
  assert.equal(await result, true);
  assert.deepEqual(shares, [{ url: "file:///cache/Notes.md" }]);
});

async function reader(t: TestContext, loaded: { markdown: string; revision: string; editable?: boolean }) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const saved: string[] = [];
  const shared: { name: string; text: string }[] = [];
  const stored: Record<string, string | undefined> = {};
  const { MarkdownReader } = phoneModule("../src/features/chat/PlanReview", {
    "react-native": { View: "View", ScrollView: "ScrollView", Modal: "Modal", StyleSheet: { create: (x: object) => x }, Alert: { alert: () => {} } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) },
    "lucide-react-native": new Proxy({}, { get: (_, k) => String(k) }),
    "./PlanDocument.dom": { __esModule: true, default: "Document" }, "./ChatGoalSheet": {},
    "@/state/files": { downloadMarkdown: (file: { name: string; text: string }) => shared.push(file) },
    "@/state/store": { useApp: { getState: () => ({ synced: false }) }, showToast: assert.fail },
    "@/state/planDrafts": { planDraft: (...key: unknown[]) => ({ read: () => stored[JSON.stringify(key)], write: (text?: string) => { stored[JSON.stringify(key)] = text; } }) },
    "@/state/link": { chatPlanAction: assert.fail },
    "@/ui": { InlineCard: "Card", Tap: "Tap", T: "T", Button: "Button", IconButton: "IconButton", space: { md: 12 }, radius: {},
      useTheme: () => ({ colors: {}, type: { body: { fontSize: 16 } } }) },
  });
  const origin = {
    noun: "file", title: "notes.md", serverId: "h2", scope: "file", id: "/notes/a.md", revision: "", allowEmpty: true,
    read: async () => ({ ...loaded, surfaceId: "/notes/a.md" }),
    save: async (markdown: string, doc: object) => { saved.push(markdown); return { ...doc, markdown, revision: "v2" }; },
    subtitle: () => "Markdown", saveLabel: () => "Save", fileName: () => "notes.md",
  };
  const screen = await mount(el(MarkdownReader, { origin, online: true, close: () => {} }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  await act(async () => {});
  return { tree, saved, shared, stored, doc: () => tree.findByType("Document" as never).props, press: (props: object) => act(async () => tree.findByProps(props).props.onPress()) };
}

test("an empty Markdown file opens in the editor and can be saved with its first text", async t => {
  const { doc, press, saved } = await reader(t, { markdown: "", revision: "v1" });
  assert.equal(doc().allowEmpty, true);
  await act(async () => doc().onReady());
  await press({ title: "Edit" });
  await act(async () => doc().onRequest("save", "# New", true));
  assert.deepEqual(saved, ["# New"]);
  assert.equal(JSON.parse(decodeURIComponent(doc().source)).markdown, "# New");
  assert.equal(doc().editing, false);
});

test("Download hands over the current unsaved text under the file's own name", async t => {
  const { doc, press, shared } = await reader(t, { markdown: "# Saved", revision: "v1" });
  await act(async () => doc().onReady());
  await press({ title: "Edit" });
  await act(async () => doc().onRequest("download", "# Unsaved", true));
  assert.deepEqual(shared, [{ name: "notes.md", text: "# Unsaved" }]);
});

test("a read-only file keeps Edit off", async t => {
  const { doc, tree } = await reader(t, { markdown: "# Saved", revision: "v1", editable: false });
  await act(async () => doc().onReady());
  assert.equal(tree.findByProps({ title: "Edit" }).props.disabled, true);
});
