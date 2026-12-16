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
    item: pdf, reads: 0, thumbs: 0,
    read: async (_id: string, options: { length: number; offset?: number }) => {
      if (options.length !== 1) host.reads++;
      return piece(host.item, host.item.version!.slice(0, options.length));
    },
  };
  const imports = {
    "expo-file-system": { Directory, File, Paths: { cache: "file:///cache" } },
    "expo-router": { Stack: { Screen: "Screen" }, useLocalSearchParams: () => ({ id: pdf.id }) },
    "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => undefined },
    "@/state/store": { onComputerChange: (reset: () => void) => resets.push(reset), useApp: create(() => ({ route: "direct", parts: {} })) },
    "@/state/link": { api: {
      "artifacts.read": (id: string, options: { length: number }) => host.read(id, options),
      "artifacts.thumbnail": async () => { host.thumbs++; return { data: base64(host.item.version!), mime: "image/jpeg" }; },
    } },
    "@/device/native": {}, "@/features/market/recipeIntent": {}, "@/link/crypto": {},
    "@/link/relay": { nextTransferChunkBytes: () => 512, transferYieldMs: () => 0 },
  };
  const data = phoneModule("../src/features/artifacts/data.ts", imports) as typeof import("../src/features/artifacts/data");
  return { data, host, files, imports, switchHost: () => resets.forEach((reset) => reset()) };
}

test("a same-path PDF rewrite refreshes the editor without replacing a dirty draft", async () => {
  const { data, host, files, imports } = phone();
  const useRevisions = create(() => ({ artifacts: 1 }));
  const { default: Preview } = phoneModule("../src/features/artifacts/ArtifactView.tsx", {
    ...imports, "./data": data, "./ArtifactBits": {}, "./NativeVideo": {}, "@/features/files/CodeView": {},
    "./PdfEditor": { PdfEditor: "PdfEditor" },
    "@/state/hooks": { ...imports["@/state/hooks"], usePart: () => useRevisions() },
    "@/ui/LinkHold": {}, "@/features/chat/navigate": {}, "@/features/chat/GifMedia": {}, "@/state/files": {},
    "expo-image": { Image: "Image" }, "@react-native-menu/menu": {}, "lucide-react-native": {},
    "react-native": { View: "View" }, "react-native-webview": { WebView: "WebView" },
    "@/ui": { Page: "Page", Loading: "Loading", T: "Text", radius: {}, space: {}, useTheme: () => ({ colors: {} }) },
  });
  async function open() {
    const mounted = await mount(el(Preview));
    try { return mounted.root.root.findByType("PdfEditor" as never).props.uri as string; }
    finally { await mounted.unmount(); }
  }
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
