import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import type { Artifact, ArtifactChunk } from "../src/link/types";
import { mount, phoneModule } from "./render-phone";

const pdf: Artifact = { id: "/form.pdf", path: "/form.pdf", name: "form.pdf", botId: "b", kind: "file", mime: "application/pdf", source: "media", time: 100, size: 3, version: "old" };
const changed = { ...pdf, version: "new" };
const base64 = (text: string) => Buffer.from(text).toString("base64");
const piece = (artifact: Artifact, text: string, offset = 0, nextOffset: number | null = null): ArtifactChunk => ({ artifact, offset, nextOffset, encoding: "base64", data: base64(text) });

// Run the actual cache and React hooks. Only the Link and native file operations are stand-ins.
function phone() {
  const files = new Map<string, string>();
  const resets: (() => void)[] = [];
  class Directory {
    uri: string;
    constructor(parent: string | Directory, name?: string) {
      this.uri = (typeof parent === "string" ? parent : parent.uri) + (name ? "/" + name : "");
    }
    get exists() { return [...files.keys()].some((path) => path.startsWith(this.uri + "/")); }
    create() {}
    delete() { for (const path of files.keys()) if (path.startsWith(this.uri + "/")) files.delete(path); }
  }
  class File extends Directory {
    get exists() { return files.has(this.uri); }
    get parentDirectory() { return new Directory(this.uri.slice(0, this.uri.lastIndexOf("/"))); }
    create() { files.set(this.uri, ""); }
    async write(text: string) { files.set(this.uri, files.get(this.uri) + Buffer.from(text, "base64").toString()); }
  }
  const host = {
    item: pdf, reads: 0, thumbs: 0, usePart: (): unknown => undefined,
    read: async (_id: string, options: { length: number; offset?: number }) => {
      if (options.length !== 1) host.reads++;
      return piece(host.item, host.item.version!.slice(0, options.length));
    },
  };
  const imports = {
    "expo-file-system": { Directory, File, Paths: { cache: "file:///cache" } },
    "expo-router": { Stack: { Screen: "Screen" }, useLocalSearchParams: () => ({ id: pdf.id }) },
    "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => host.usePart() },
    "@/state/store": { onComputerChange: (reset: () => void) => resets.push(reset), useApp: create(() => ({ route: "direct", parts: {} })) },
    "@/state/link": { api: {
      "artifacts.read": (id: string, options: { length: number }) => host.read(id, options),
      "artifacts.thumbnail": async () => { host.thumbs++; return { data: base64(host.item.version!), mime: "image/jpeg" }; },
    } },
    "@/device/native": {}, "@/features/market/recipeIntent": {}, "@/state/unified": { hostOfId: (_id: string, primary: string | null) => primary },
    "@/link/crypto": { unb64u: (value: string) => Buffer.from(value, "base64url"), fromUtf8: (value: Buffer) => value.toString() },
    "@/link/relay": { nextTransferChunkBytes: () => 512, transferYieldMs: () => 0 },
  };
  const data = phoneModule("../src/features/artifacts/data.ts", imports) as typeof import("../src/features/artifacts/data");
  return { data, host, files, imports, switchHost: () => resets.forEach((reset) => reset()) };
}

function previewFixture(id = pdf.id) {
  const { data, host, files, imports } = phone();
  const useRevisions = create(() => ({ artifacts: 1, pairing: { serverId: "first" }, link: "online", synced: true, writable: true }));
  host.usePart = () => useRevisions();
  const { default: Preview, FileDetail } = phoneModule("../src/features/artifacts/ArtifactView.tsx", {
    ...imports, "./data": data, "./ArtifactBits": {}, "./NativeVideo": {}, "@/features/files/CodeView": {},
    "./PdfEditor": { PdfEditor: "PdfEditor" },
    "expo-router": { ...imports["expo-router"], useLocalSearchParams: () => ({ id }) },
    "@/state/store": { ...imports["@/state/store"], useApp: useRevisions },
    "@/features/chat/PlanReview": { MarkdownReader: "MarkdownReader" },
    "@/state/markdownFiles": { markdownTarget: (rawId: string) => ({ rawId, serverId: useRevisions.getState().pairing.serverId }) },
    "@/state/hooks": { ...imports["@/state/hooks"], useHostMember: () => false, useHostCapability: () => useRevisions(s => s.writable) },
    "@/features/bots/FaceScroll": { useFaceInsets: () => ({}) }, "@/features/face/FacePage": { FacePage: "Page" },
    "@/ui/LinkHold": {}, "@/features/chat/navigate": {}, "@/features/chat/GifMedia": {}, "@/state/files": {}, "./fileActions": { useProjectChoices: () => null },
    "expo-image": { Image: "Image" }, "@react-native-menu/menu": {}, "lucide-react-native": {},
    "react-native": { View: "View", Text: "NativeText" }, "react-native-webview": { WebView: "WebView" },
    "@/ui": { Page: "Page", Button: "Button", Loading: "Loading", EmptyState: "EmptyState", T: "Text", radius: {}, space: {}, useTheme: () => ({ colors: {}, type: {} }) },
  });
  return { Preview, FileDetail, host, files, useRevisions, data };
}

test("embedded preview reads the selected text once without a second screen or editable draft", async t => {
  const { FileDetail, host } = previewFixture();
  host.item = { ...pdf, id: "notes", name: "notes.md", mime: "text/markdown", version: "Actual contents" };
  const { root, unmount } = await mount(el(FileDetail, { id: "notes" }));
  t.after(unmount);
  await act(async () => root.update(el(FileDetail, { id: "notes" })));
  assert.equal(root.root.findByType("NativeText").props.children, "Actual contents");
  assert.equal(host.reads, 1);
  assert.equal(root.root.findAllByType("Screen").length, 0);
  assert.equal(root.root.findAllByType("MarkdownReader").length, 0);
});

test("Files keeps the opened Markdown ID across a refresh, but never across computers", async t => {
  const { Preview, host, useRevisions } = previewFixture("/work/notes.md");
  host.item = { ...pdf, id: "indexed", name: "notes.md", path: "/work/notes.md", mime: "text/markdown" };
  useRevisions.setState({ writable: false });
  const screen = await mount(el(Preview));
  t.after(screen.unmount);
  const reader = () => screen.root.root.findByType("MarkdownReader" as never);
  const original = reader();
  assert.equal(original.props.origin.id, "indexed");
  host.item = { ...host.item, id: "new-index" };
  await act(async () => useRevisions.setState({ artifacts: 2, writable: true }));
  assert.ok(reader() === original, "a changed index ID must not replace the editor");
  assert.equal(reader().props.origin.id, "indexed");
  assert.equal(reader().props.writable, true);
  const read = host.read;
  host.read = async () => { throw new Error("unavailable"); };
  await act(async () => useRevisions.setState({ artifacts: 3 }));
  assert.ok(reader() === original, "a failed refresh must not close the editor");
  host.read = read;
  host.item = { ...host.item, id: "indexed" };
  await act(async () => useRevisions.setState({ pairing: { serverId: "second" } }));
  assert.ok(reader() !== original, "a different computer needs a new editor");
  assert.equal(reader().props.origin.serverId, "second");
});

test("a same-path PDF rewrite refreshes the editor without replacing a dirty draft", async () => {
  const { Preview, host, files, useRevisions, data } = previewFixture();
  async function open() {
    const mounted = await mount(el(Preview));
    try { return mounted.root.root.findByType("PdfEditor" as never).props.uri as string; }
    finally { await mounted.unmount(); }
  }
  host.item = { ...pdf, size: 30 * 1024 * 1024 };
  const large = await mount(el(Preview));
  try {
    const page = large.root.root.findByType("Page" as never);
    assert.equal(page.props.title, pdf.name);
    assert.equal(page.findByType("EmptyState" as never).props.action, "Download");
    assert.equal(host.reads, 0);
  } finally { await large.unmount(); }
  host.item = pdf;
  const first = await open();
  assert.equal(files.get(first), "old");
  assert.equal(await open(), first);
  assert.equal(host.reads, 1, "metadata reads don't pull unchanged bytes again");
  const view = await mount(el(Preview));
  const editor = () => view.root.root.findByType("PdfEditor" as never).props;
  try {
    await act(async () => editor().onDirty(true));
    host.item = changed;
    await act(async () => { useRevisions.setState({ artifacts: 2 }); });
    assert.equal(editor().changed, true);
    assert.equal(editor().uri, first);
    assert.equal(files.get(first), "old");
    await act(async () => editor().onDirty(false));
    assert.equal(files.get(editor().uri), "new");
  } finally { await view.unmount(); }
  const second = await open();
  assert.equal(files.get(second), "new");
  assert.notEqual(second, first);
  assert.equal(files.has(first), false);
  assert.equal(await data.download({ ...changed, id: "another-message", time: 200 }), second);
  assert.equal(host.reads, 2);
  files.delete(second);
  assert.equal(files.get(await data.download(changed)), "new", "the OS may evict cached files");
  assert.equal(host.reads, 3);
});

test("losing the PDF process or its computer releases the pinned draft and back guard", async () => {
  const useApp = create(() => ({ pairing: { serverId: "first" } }));
  let guarded = false;
  const { PdfEditor } = phoneModule("../src/features/artifacts/PdfEditor.tsx", {
    "expo-asset": { Asset: { fromModule: () => ({ downloadAsync: async () => ({ localUri: "file:///editor" }) }) } },
    "../../../assets/pdf-editor.html": 1, "expo-file-system": { File: class { async text() { return "<html></html>"; } } },
    "@/features/face/FacePage": { FacePage: "Page" }, "lucide-react-native": {}, "react-native": { View: "View", Platform: { OS: "ios" } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ left: 0, right: 0, bottom: 0 }) },
    "react-native-webview": { WebView: "WebView" }, "@/state/store": { useApp }, "@/state/files": {}, "@/link/crypto": {},
    "@/ui": { Button: "Button", T: "Text", Loading: "Loading", EmptyState: "EmptyState", space: {}, useTheme: () => ({ colors: {} }) },
    "@/ui/useDraftExit": { useDraftExit: (value: boolean) => { guarded = value; } },
    "../../../modules/botkins-export": {}, "../chat/split": {}, "../chat/uploads": {},
  });
  for (const stop of ["crash", "switch"]) {
    const pins: boolean[] = [];
    const view = await mount(el(PdfEditor, { artifact: pdf, uri: "file:///form.pdf", onDirty: (dirty: boolean) => pins.push(dirty) }), { createNodeMock: () => ({}) });
    try {
      const web = view.root.root.findByType("WebView" as never).props;
      await act(async () => web.onMessage({ nativeEvent: { data: JSON.stringify({ type: "dirty", dirty: true }) } }));
      assert.equal(guarded, true);
      await act(async () => {
        if (stop === "crash") web.onContentProcessDidTerminate();
        else useApp.setState({ pairing: { serverId: "other" } });
      });
      assert.equal(view.root.root.findAllByType("WebView" as never).length, 0);
      assert.deepEqual(pins, [true, false]);
      assert.equal(guarded, false);
    } finally { await view.unmount(); }
  }
});

test("inline images and video posters use the current version without refetching unchanged media", async () => {
  const { data, host, files } = phone();
  const image: Artifact = { ...pdf, name: "a.png", path: "/a.png", kind: "image", mime: "image/png" };
  host.item = image;
  function Media({ item }: { item: Artifact }) {
    const picture = data.useInlinePicture(item);
    const poster = data.useThumbnail({ ...item, kind: "video" });
    return el("Preview", { picture: picture.uri, poster });
  }
  const mounted = await mount(el(Media, { item: image }));
  const view = () => mounted.root.root.findByType("Preview" as never).props;
  try {
    assert.equal(files.get(view().picture), "old");
    assert.equal(view().poster, "data:image/jpeg;base64," + base64("old"));
    await act(async () => mounted.root.update(el(Media, { item: { ...image } })));
    assert.deepEqual([host.reads, host.thumbs], [1, 2]);
    host.item = { ...image, version: "new" };
    await act(async () => mounted.root.update(el(Media, { item: host.item })));
    assert.equal(view().poster, "data:image/jpeg;base64," + base64("new"));
    assert.equal(files.get(view().picture), "new");
    assert.deepEqual([host.reads, host.thumbs], [2, 4]);
  } finally { await mounted.unmount(); }
});

test("an older in-flight download cannot complete over a newer one or delete its bytes", async () => {
  const { data, host, files } = phone();
  const paused = Promise.withResolvers<ArtifactChunk>();
  const started = Promise.withResolvers<void>();
  host.read = async () => { started.resolve(); return paused.promise; };
  const old = data.download(pdf);
  await started.promise;
  host.read = async () => piece(changed, "new");
  const fresh = data.download(changed);
  const same = data.download(changed);
  paused.resolve(piece(pdf, "old"));
  await assert.rejects(old, /stopped|changed/i);
  const uri = await fresh;
  assert.equal(await same, uri);
  assert.deepEqual([...files.values()], ["new"]);
  assert.equal(await data.download(changed), uri);
});

test("a rewrite between chunks does not leave a mixed-version download", async () => {
  const { data, host, files } = phone();
  host.read = async (_id, { offset }) => offset ? piece(changed, "ew", 1) : piece(pdf, "o", 0, 1);
  await assert.rejects(data.download(pdf), /changed/i);
  assert.equal(files.size, 0);
});

test("similarly named artifacts on two computers do not share downloads or thumbnails", async () => {
  const { data, files, host, switchHost } = phone();
  const one = { ...pdf, botId: "rh~a~bot", id: "rh~a~id" };
  const two = { ...pdf, botId: "rh~b~bot", id: "rh~b~id" };
  const first = await data.download(one);
  const second = await data.download(two);
  await Promise.all([data.loadThumbnail(one), data.loadThumbnail(two)]);
  assert.notEqual(first, second);
  assert.equal(files.size, 2);
  switchHost();
  assert.equal(files.size, 0);
  assert.notEqual(await data.download(one), first);
  await data.loadThumbnail(one);
  assert.deepEqual([host.reads, host.thumbs], [3, 3]);
});

test("a busy thumbnail cache still resolves every active request", async () => {
  const { data, host } = phone();
  const replies = await Promise.all(Array.from({ length: 125 }, (_, i) => data.loadThumbnail({ ...pdf, path: `/docs/form-${i}.pdf`, id: String(i) })));
  assert.equal(replies.filter(Boolean).length, 125);
  assert.equal(host.reads, 0);
});

test("legacy metadata still gets cache hits and reloads a changed time or size", async () => {
  const { data, host, files } = phone();
  const legacy = { ...pdf, version: undefined };
  let text = "old";
  host.item = legacy;
  host.read = async () => piece(host.item, text);
  const uri = await data.download(legacy);
  assert.equal(await data.download({ ...legacy }), uri);
  host.item = { ...legacy, time: 101 };
  text = "new";
  assert.equal(files.get(await data.download(host.item)), "new");
  host.item = { ...host.item, size: 4 };
  text = "more";
  assert.equal(files.get(await data.download(host.item)), "more");
  assert.equal(files.size, 1);
});
