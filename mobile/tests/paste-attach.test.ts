// Pasting into the message box (src/features/chat/paste.ts, pasteInput.tsx and Composer.tsx):
// what a paste payload turns into, the "Paste" row of the attach menu, a build without the package,
// and that a pasted picture goes through the same `addFiles` as the photo picker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { clipboardPicture, endingOf, isLocalAddress, NO_PICTURE, pastedFiles, pastedPictureName, showPasteRow, stamp, type PastePayload } from "../src/features/chat/paste";
import { mount, phoneModule } from "./render-phone";

const NOW = new Date(2026, 11, 9, 22, 41, 7);
const size = (uri: string) => uri.length;

// ── What a paste turns into ──

test("a pasted picture becomes one attachment named by the time it was pasted", () => {
  const files = pastedFiles({ type: "images", uris: ["file:///var/mobile/Caches/9F2A.png"] }, () => 4096, NOW);
  assert.deepEqual(files, [{ name: "Pasted image 2026-12-09 at 22.41.07.png", uri: "file:///var/mobile/Caches/9F2A.png", size: 4096, kind: "image" }]);
});

test("several pictures come in the order pasted, each named apart, each once", () => {
  const files = pastedFiles({ type: "images", uris: ["file:///a/1.png", "file:///a/2.gif", "file:///a/1.png", "file:///a/3.jpeg"] }, size, NOW);
  assert.deepEqual(
    files.map((f) => [f.name, f.uri]),
    [
      ["Pasted image 2026-12-09 at 22.41.07.png", "file:///a/1.png"],
      ["Pasted image 2026-12-09 at 22.41.07 (2).gif", "file:///a/2.gif"],
      ["Pasted image 2026-12-09 at 22.41.07 (3).jpg", "file:///a/3.jpeg"],
    ],
  );
});

test("text and what the system did not hand over attach nothing, so the field keeps its text as before", () => {
  assert.deepEqual(pastedFiles({ type: "text", value: "hello" }, size, NOW), []);
  assert.deepEqual(pastedFiles({ type: "unsupported" }, size, NOW), []);
  assert.deepEqual(pastedFiles(null, size, NOW), []);
  assert.deepEqual(pastedFiles(undefined, size, NOW), []);
  assert.deepEqual(pastedFiles({ type: "images" } as unknown as PastePayload, size, NOW), []);
});

test("only a file on the phone is attached: never a web address or something odd", () => {
  const uris = ["https://example.com/a.png", "javascript:alert(1)", "", "content://media/external/1", "/var/mobile/x.webp", 7 as unknown as string, "file:///ok/y.heic"];
  assert.deepEqual(pastedFiles({ type: "images", uris }, size, NOW).map((f) => f.uri), ["content://media/external/1", "/var/mobile/x.webp", "file:///ok/y.heic"]);
  assert.equal(isLocalAddress("file:///a"), true);
  assert.equal(isLocalAddress("http://a"), false);
  assert.equal(isLocalAddress("file://" + "x".repeat(5000)), false);
});

test("the size is read for each picture so the composer's own 25 MB check can refuse it with its words", () => {
  const big = 26 * 1024 * 1024;
  const files = pastedFiles({ type: "images", uris: ["file:///a/big.png", "file:///a/small.png"] }, (uri) => (uri.includes("big") ? big : 10), NOW);
  assert.deepEqual(files.map((f) => f.size), [big, 10]);
});

test("a file's ending comes from its address, and an unknown one is called png", () => {
  assert.equal(endingOf("file:///a/B.PNG"), "png");
  assert.equal(endingOf("file:///a/b.jpeg?x=1#y"), "jpg");
  assert.equal(endingOf("file:///a/b.gif"), "gif");
  assert.equal(endingOf("file:///a/b.webp"), "webp");
  assert.equal(endingOf("file:///a/no-ending"), "png");
  assert.equal(endingOf("file:///a/b.exe"), "png");
  assert.equal(pastedPictureName("file:///a/x.gif", 0, NOW), "Pasted image 2026-12-09 at 22.41.07.gif");
  assert.equal(stamp(new Date(2027, 0, 2, 3, 4, 5)), "2027-01-02 at 03.04.05");
});

// ── The attach menu's Paste row ──

test("the clipboard's picture is written as a png named by its time, or the words say there is none", () => {
  const ok = clipboardPicture({ data: "data:image/png;base64,iVBORw0KGgo=", size: { width: 1, height: 1 } }, NOW);
  assert.deepEqual(ok, { base64: "iVBORw0KGgo=", name: "Pasted image 2026-12-09 at 22.41.07.png" });
  assert.deepEqual(clipboardPicture({ data: "data:image/jpeg;base64,/9j/4AAQ" }, NOW), { base64: "/9j/4AAQ", name: "Pasted image 2026-12-09 at 22.41.07.jpg" });
  assert.deepEqual(clipboardPicture({ data: "AAAA\nBBBB" }, NOW), { base64: "AAAABBBB", name: "Pasted image 2026-12-09 at 22.41.07.png" });
  for (const bad of [null, undefined, { data: "" }, { data: "data:image/png;base64," }, { data: "data:image/png;base64,not base64 !!" }, { data: 5 as unknown as string }]) {
    assert.deepEqual(clipboardPicture(bad, NOW), { error: NO_PICTURE }, JSON.stringify(bad));
  }
  assert.equal(NO_PICTURE, "There's no picture on the clipboard.");
});

test("Paste shows in the menu only while the clipboard holds a picture and files may be attached", () => {
  assert.equal(showPasteRow(true, null), true);
  assert.equal(showPasteRow(false, null), false);
  assert.equal(showPasteRow(true, "Group chats take text only."), false);
});

// ── The wrapper, the clipboard and a build without the package ──

type Listener = (state: string) => void;
function loadPasteInput(options: { package?: boolean; hasImage?: () => Promise<boolean>; image?: unknown; written?: unknown[] } = {}) {
  const appListeners = new Set<Listener>();
  const clipboardListeners = new Set<() => void>();
  const written = options.written ?? [];
  const Wrapper = (p: Record<string, unknown>) => el("PasteWrapper", p, p.children as never);
  const mod = phoneModule("../src/features/chat/pasteInput", {
    "react-native": { AppState: { addEventListener: (_: string, fn: Listener) => (appListeners.add(fn), { remove: () => appListeners.delete(fn) }) } },
    "expo-file-system": {
      Paths: { cache: "file:///cache/" },
      File: class {
        uri: string;
        size = 321;
        constructor(base: string, name: string) {
          this.uri = base + name;
        }
        create() {}
        async write(data: string, o: unknown) {
          written.push([this.uri, data, o]);
        }
      },
    },
    // Left out, the real package is loaded: with no native code in Node (as in a build without it) loading it throws.
    ...(options.package === false ? {} : { "expo-paste-input": { TextInputWrapper: Wrapper } }),
    "expo-clipboard": {
      hasImageAsync: options.hasImage ?? (async () => true),
      getImageAsync: async () => options.image ?? null,
      addClipboardListener: (fn: () => void) => (clipboardListeners.add(fn), { remove: () => clipboardListeners.delete(fn) }),
    },
  }) as typeof import("../src/features/chat/pasteInput");
  return { mod, appListeners, clipboardListeners, written };
}

test("the field is wrapped by the paste package and handed the paste callback, with its style kept", async () => {
  const { mod } = loadPasteInput();
  const calls: unknown[] = [];
  const onPaste = (p: unknown) => calls.push(p);
  const style = { position: "absolute" };
  const { root, unmount } = await mount(el(mod.PasteWrap, { onPaste, style }, el("TextInput", { testID: "field" })));
  const wrapper = root.root.findByType("PasteWrapper" as never);
  assert.equal(wrapper.props.onPaste, onPaste);
  assert.equal(wrapper.props.style, style);
  assert.equal(wrapper.findByProps({ testID: "field" }).type, "TextInput");
  await unmount();
});

test("a build without the package draws the field as it was", async () => {
  const { mod } = loadPasteInput({ package: false });
  const { root, unmount } = await mount(el(mod.PasteWrap, { onPaste: () => {}, style: {} }, el("TextInput", { testID: "field" })));
  assert.equal(root.root.findAllByType("PasteWrapper" as never).length, 0);
  assert.equal(root.root.findByProps({ testID: "field" }).type, "TextInput");
  await unmount();
});

async function watch(mod: typeof import("../src/features/chat/pasteInput"), enabled = true) {
  const seen: boolean[] = [];
  const Probe = ({ on }: { on: boolean }) => {
    const has = mod.useClipboardImage(on);
    seen.push(has);
    return null;
  };
  const view = await mount(el(Probe, { on: enabled }));
  return { seen, view, last: () => seen[seen.length - 1] };
}

test("the Paste row's check follows the clipboard: when the box appears, when the app returns and when it changes", async () => {
  let has = false;
  const { mod, appListeners, clipboardListeners } = loadPasteInput({ hasImage: async () => has });
  const probe = await watch(mod);
  assert.equal(probe.last(), false);
  has = true;
  await act(async () => [...clipboardListeners].forEach((fn) => fn()));
  assert.equal(probe.last(), true);
  has = false;
  await act(async () => [...appListeners].forEach((fn) => fn("active")));
  assert.equal(probe.last(), false);
  has = true;
  await act(async () => [...appListeners].forEach((fn) => fn("background")));
  assert.equal(probe.last(), false, "going to the background does not look");
  await probe.view.unmount();
  assert.equal(appListeners.size + clipboardListeners.size, 0, "listeners are removed");
});

test("nothing is looked up while files cannot be attached, and a clipboard that cannot be read means no row", async () => {
  const calls: string[] = [];
  const off = loadPasteInput({ hasImage: async () => (calls.push("looked"), true) });
  const blocked = await watch(off.mod, false);
  assert.equal(blocked.last(), false);
  assert.deepEqual(calls, []);
  await blocked.view.unmount();
  const broken = loadPasteInput({ hasImage: async () => { throw new Error("denied"); } });
  const probe = await watch(broken.mod);
  assert.equal(probe.last(), false);
  await probe.view.unmount();
});

test("the clipboard's picture is saved in the cache and handed over like a photo", async () => {
  const written: unknown[] = [];
  const { mod } = loadPasteInput({ image: { data: "data:image/png;base64,iVBORw0KGgo=", size: { width: 2, height: 2 } }, written });
  const result = await mod.clipboardAttachment();
  assert.ok("file" in result);
  if ("file" in result) {
    assert.match(result.file.name, /^Pasted image \d{4}-\d\d-\d\d at \d\d\.\d\d\.\d\d\.png$/);
    assert.equal(result.file.kind, "image");
    assert.equal(result.file.size, 321);
    assert.ok(result.file.uri.startsWith("file:///cache/botkins-paste-"));
  }
  assert.deepEqual((written[0] as unknown[]).slice(1), ["iVBORw0KGgo=", { encoding: "base64" }]);
});

test("a clipboard with no picture, or a build without the clipboard, answers in words and never throws", async () => {
  assert.deepEqual(await loadPasteInput({ image: null }).mod.clipboardAttachment(), { error: NO_PICTURE });
  assert.deepEqual(await loadPasteInput({ image: { data: "" } }).mod.clipboardAttachment(), { error: NO_PICTURE });
});

// ── The composer ──

test("the composer sends a pasted picture through addFiles, the photo picker's own function, and keeps the field's props", () => {
  const source = readFileSync(join(__dirname, "../src/features/chat/Composer.tsx"), "utf8");
  // One path: addFiles checks the count and the 25 MB, makes the chip and starts the upload.
  assert.match(source, /const onPasteInput = \(payload: PastePayload\) => \{[\s\S]*?addFiles\(pictures\);/);
  assert.match(source, /addFiles\(\[pasted\.file\]\)/);
  assert.match(source, /pastedFiles\(payload, sizeOf\)/);
  // A chat that takes no files says what the attach button says.
  assert.match(source, /if \(attachBlocked\) return Alert\.alert\("Can't attach files here", attachBlocked\)/);
  // The wrapper fills the same frame the field filled, and the field keeps its own props.
  assert.match(source, /<PasteWrap onPaste=\{onPasteInput\} style=\{StyleSheet\.absoluteFill\}>\s*<TextInput\s+ref=\{inputRef\}\s+testID="composer-input"/);
  assert.match(source, /style=\{\[StyleSheet\.absoluteFill, type\.body, \{ color: hasInlineTags \? "transparent" : colors\.ink, paddingHorizontal: 0, paddingVertical: EDITOR_INSET \}\]\}/);
  // The field stays uncontrolled: no `value` is given to it.
  assert.doesNotMatch(source.slice(source.indexOf("<PasteWrap"), source.indexOf("</PasteWrap>")), /\bvalue=\{/);
  // The menu's Paste row is conditional and goes to its own action.
  assert.match(source, /showPasteRow\(clipboardHasPicture, attachBlocked\)/);
  assert.match(source, /if \(id === "paste"\)/);
});
