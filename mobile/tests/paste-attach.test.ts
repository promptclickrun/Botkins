// Pasting into the message box (src/features/chat/paste.ts, pasteInput.tsx and Composer.tsx):
// what a paste payload turns into, a build without the package,
// and that a pasted picture goes through the same `addFiles` as the photo picker.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createElement as el } from "react";
import { endingOf, isLocalAddress, pastedFiles, pastedPictureName, stamp, type PastePayload } from "../src/features/chat/paste";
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

test("the size is read for each pasted picture", () => {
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

// ── The wrapper and a build without the package ──

function loadPasteInput(options: { package?: boolean } = {}) {
  const Wrapper = (p: Record<string, unknown>) => el("PasteWrapper", p, p.children as never);
  const mod = phoneModule("../src/features/chat/pasteInput", {
    // Left out, the real package is loaded: with no native code in Node (as in a build without it) loading it throws.
    ...(options.package === false ? {} : { "expo-paste-input": { TextInputWrapper: Wrapper } }),
  }) as typeof import("../src/features/chat/pasteInput");
  return { mod };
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

// ── The composer ──

test("the composer sends a pasted picture through addFiles, the photo picker's own function, and keeps the field's props", () => {
  const source = readFileSync(join(__dirname, "../src/features/chat/Composer.tsx"), "utf8");
  // One path: addFiles checks the count, makes the chip and starts the upload.
  assert.match(source, /const onPasteInput = \(payload: PastePayload\) => \{[\s\S]*?addFiles\(pictures\);/);
  assert.match(source, /pastedFiles\(payload, sizeOf\)/);
  // A chat that takes no files says what the attach button says.
  assert.match(source, /if \(attachBlocked\) return Alert\.alert\("Can't attach files here", attachBlocked\)/);
  // The wrapper fills the same frame the field filled, and the field keeps its own props.
  assert.match(source, /<PasteWrap onPaste=\{onPasteInput\} style=\{StyleSheet\.absoluteFill\}>\s*\{decorateField\(<TextInput\s+ref=\{inputRef\}\s+testID="composer-input"/);
  assert.match(source, /style=\{\[StyleSheet\.absoluteFill, type\.body, \{ color: inputColor, paddingHorizontal: 0, paddingVertical: EDITOR_INSET \}\]\}/);
  // The field stays uncontrolled: no `value` is given to it.
  assert.doesNotMatch(source.slice(source.indexOf("<PasteWrap"), source.indexOf("</PasteWrap>")), /\bvalue=\{/);
});
