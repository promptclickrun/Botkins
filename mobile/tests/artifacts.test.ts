// Artifacts ("artifacts-v1"): what a bot made or was given, read from the computer's own index.
// This checks what the link lets a phone ask (link-host/methods.mjs).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, createElement as el } from "react";
import { MAX_ARTIFACT_CHUNK, MAX_RESOLVE_PATHS, REMOTE_METHODS, remoteArgs } from "../link-host/methods.mjs";
import { detectPaths, isLinkablePath } from "../src/features/chat/paths";
import { MockBackend } from "../link-host/mock-backend.mjs";
import type { Artifact, ArtifactChunk, ArtifactPage } from "../src/link/types";
import { isHtmlFile, openRoute, PAGE_LIMIT, pickArtifact, readWholePage } from "../../desktop/src/shared/htmlFile";
import { batches, canSaveToPhotos, clampVideoRatio, extOf, FILTERS, groupGalleryParts, inFilter, isBig, isMedia, isTextPreview, isVisualMedia, kindOf, type Known, linkedSpans, linkKey, mediaOf, messageParts, PathResolver, type PreviewKind, previewKind, rowLine, sizeWords, sourceWord, TEXT_LIMIT, textView, uniquePaths, visualMediaFromParts } from "../src/features/artifacts/logic";
import { claimMobileMedia, releaseMobileMedia, stopActiveMobileMedia } from "../src/features/artifacts/activeMedia";
import { type Colors, contrast, THEMES } from "../src/ui/themes";
import { mount, phoneModule } from "./render-phone";

const said = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

test("Files and folders clear both landscape edges and show one header with Back on a pushed page", async t => {
  const requests: { folder?: string }[] = [];
  const { default: Files } = phoneModule("../src/features/artifacts/ArtifactList", {
    "@/features/files/DuoBrowser": {}, "./ArtifactView": {},
    "@/state/store": { useApp: read => read({}) },
    "expo-router": { useLocalSearchParams: () => ({ folder: "sub", botId: "a" }) },
    "lucide-react-native": {}, "react-native": { View: "View", FlatList: "List", RefreshControl: "Refresh" },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 0, bottom: 21 }) },
    "@/state/hooks": { useBot: () => null, useBots: () => [{ id: "a" }], useOnline: () => true, useCapability: () => true },
    "@/state/homeTarget": { useHomeId: () => "a" }, "@/state/prefs": { usePrefs: () => "clean" },
    "@/ui": { useShape: () => ({ left: 47, right: 34, tabRoom: 62 }), useTheme: () => ({ colors: {} }),
      space: { xl: 20, xxl: 24 }, CompactHeader: "Header", T: "Text", EmptyState: "Empty", LinkBanner: "Banner", Chip: "Chip" },
    "./ArtifactBits": {}, "./data": { useArtifactList: request => { requests.push(request); return { loaded: true, items: [] }; } },
  });
  for (const dock of [true, false]) {
    const screen = await mount(el(Files, { dock }));
    t.after(screen.unmount);
    const root = screen.root.root;
    const list = root.findByType("List").props;
    assert.equal(requests.at(-1)?.folder, dock ? undefined : "sub");
    assert.equal(root.findAllByType("Header").length, 1);
    assert.equal(root.findByType("Header").props.back, !dock);
    assert.equal(list.contentInsetAdjustmentBehavior, "never");
    const { paddingLeft, paddingRight, paddingBottom } = list.contentContainerStyle;
    assert.deepEqual([paddingLeft, paddingRight, paddingBottom], dock ? [67, 54, 107] : [67, 54, 45]);
  }
});

test("a phone may make the four artifact calls, each cut to its shape", () => {
  for (const name of ["artifacts.list", "artifacts.read", "artifacts.thumbnail", "artifacts.resolve"]) assert.ok(REMOTE_METHODS.has(name), name);
  assert.equal(MAX_ARTIFACT_CHUNK, 512 * 1024);
  assert.equal(MAX_RESOLVE_PATHS, 20);

  assert.deepEqual(remoteArgs("artifacts.list", [{ botId: "b1", chatId: "c1", kind: "media", folder: "f1", cursor: "x", path: "/etc" }]), [{ botId: "b1", chatId: "c1", kind: "media", folder: "f1", cursor: "x" }]);
  assert.deepEqual(remoteArgs("artifacts.list", [{ botId: "b1" }]), [{ botId: "b1" }]);
  assert.equal(said(() => remoteArgs("artifacts.list", [{}])), "Choose a bot.");
  for (const bad of [{ botId: "b1", kind: "all" }, { botId: "b1", chatId: 7 }, { botId: "b1", cursor: "" }, { botId: "b1", folder: {} }]) assert.equal(said(() => remoteArgs("artifacts.list", [bad])), "That list can't be shown.", JSON.stringify(bad));

  assert.deepEqual(remoteArgs("artifacts.read", ["a1"]), ["a1", {}]);
  assert.deepEqual(remoteArgs("artifacts.read", ["a1", { offset: 524288, length: 1024, encoding: "utf8" }]), ["a1", { offset: 524288, length: 1024 }]);
  for (const bad of [["", {}], [7, {}], ["a\0b", {}], ["/Users/x/../../etc/passwd", {}], ["a1", { offset: -1 }], ["a1", { offset: 1.5 }], ["a1", { length: 0 }], ["a1", { length: MAX_ARTIFACT_CHUNK + 1 }]]) assert.equal(said(() => remoteArgs("artifacts.read", bad)), "That file can't be opened.", JSON.stringify(bad));

  assert.deepEqual(remoteArgs("artifacts.thumbnail", ["a1"]), ["a1", {}]);
  assert.deepEqual(remoteArgs("artifacts.thumbnail", ["a1", { size: 160, more: 1 }]), ["a1", { size: 160 }]);
  assert.equal(said(() => remoteArgs("artifacts.thumbnail", ["a1", { size: 4000 }])), "That picture can't be shown at that size.");
  assert.equal(said(() => remoteArgs("artifacts.thumbnail", [""])), "That file can't be opened.");

  assert.deepEqual(remoteArgs("artifacts.resolve", [{ chatId: "c1", paths: ["/Users/demo/a.png", "~/notes.md", "C:\\Users\\x\\a.txt"], botId: "b9" }]), [{ chatId: "c1", paths: ["/Users/demo/a.png", "~/notes.md", "C:\\Users\\x\\a.txt"] }]);
  for (const bad of [{ paths: ["/a"] }, { chatId: "c1", paths: [] }, { chatId: "c1", paths: "x" }, { chatId: "c1", paths: [7] }, { chatId: "c1", paths: ["/a/../b"] }, { chatId: "c1", paths: Array.from({ length: MAX_RESOLVE_PATHS + 1 }, (_, n) => "/f" + n) }])
    assert.equal(said(() => remoteArgs("artifacts.resolve", [bad])), "Those paths can't be looked up.", JSON.stringify(bad).slice(0, 60));
});

// ---- the paths written in a message (src/features/chat/paths.ts), against the cases both apps share

test("every shared case of path detection: what is linked, and what is not", () => {
  const shared = JSON.parse(readFileSync(new URL("../docs/path-detection.json", import.meta.url), "utf8")) as { cases: { name: string; text: string; links: { text: string; path: string; media?: true }[] }[] };
  assert.ok(shared.cases.length >= 35);
  for (const each of shared.cases) {
    const found = detectPaths(each.text).map((span) => ({ text: each.text.slice(span.start, span.end), path: span.path, ...(span.media && { media: true }) }));
    assert.deepEqual(found, each.links, each.name);
  }
  // Both kinds are well covered: cases that link something, and cases that must link nothing.
  assert.ok(shared.cases.filter((each) => each.links.length > 0).length >= 20);
  assert.ok(shared.cases.filter((each) => each.links.length === 0).length >= 12);
});

test("spans never overlap, are in order, and never hold a path the link refuses to ask about", () => {
  const text = "MEDIA:/Users/sam/a.png then \"/Users/sam/b c.txt\" and `/Users/sam/d.txt` and /Users/sam/e.txt.\n```\n/Users/sam/f.txt\n```";
  const spans = detectPaths(text);
  assert.equal(spans.length, 5);
  for (let index = 1; index < spans.length; index++) assert.ok(spans[index]!.start >= spans[index - 1]!.end);
  // Whatever is detected passes the link's own check for a path (no "..", no NUL, a sensible length).
  assert.deepEqual(remoteArgs("artifacts.resolve", [{ chatId: "c1", paths: spans.map((span) => span.path) }]), [{ chatId: "c1", paths: spans.map((span) => span.path) }]);
  assert.equal(isLinkablePath("/Users/sam/" + "x".repeat(2000)), false);
  assert.equal(isLinkablePath("/Users/sam/a\u0000b"), false);
  assert.deepEqual(detectPaths(""), []);
});

// ---- the phone's own logic for artifacts (src/features/artifacts/logic.ts)

const art = (over: Partial<Artifact> = {}): Artifact => ({ id: "a1", botId: "b1", path: "/Users/sam/a.txt", name: "a.txt", kind: "file", mime: "text/plain", size: 10, time: 0, source: "tool", ...over });

test("the filter: All asks for everything, Files for everything but pictures, video and sound, Media for those", () => {
  assert.deepEqual(FILTERS.map((each) => each.label), ["All", "Files", "Media"]);
  assert.equal(kindOf("all"), undefined);
  assert.equal(kindOf("files"), "files");
  assert.equal(kindOf("media"), "media");
  for (const kind of ["image", "video", "audio"] as const) {
    assert.equal(isMedia({ kind }), true, kind);
    assert.equal(inFilter("media", { kind }), true, kind);
    assert.equal(inFilter("files", { kind }), false, kind);
  }
  for (const kind of ["file", "folder"] as const) {
    assert.equal(isMedia({ kind }), false, kind);
    assert.equal(inFilter("files", { kind }), true, kind);
    assert.equal(inFilter("media", { kind }), false, kind);
  }
  for (const kind of ["file", "folder", "image", "video", "audio"] as const) assert.equal(inFilter("all", { kind }), true, kind);
});

test("a preview is chosen by kind, type and the name's ending", () => {
  const cases: [Partial<Artifact>, PreviewKind][] = [
    [{ kind: "image", mime: "image/webp", name: "beacon.webp" }, "image"],
    [{ kind: "file", mime: "application/octet-stream", name: "shot.PNG" }, "image"],
    [{ kind: "video", mime: "video/mp4", name: "clip.mp4" }, "video"],
    [{ kind: "file", mime: "video/quicktime", name: "clip" }, "video"],
    [{ kind: "audio", mime: "audio/wav", name: "standup tone.wav" }, "audio"],
    [{ kind: "file", mime: "", name: "song.m4a" }, "audio"],
    [{ kind: "file", mime: "text/markdown", name: "README.md" }, "markdown"],
    [{ kind: "file", mime: "text/plain", name: "notes.md" }, "markdown"],
    [{ kind: "file", mime: "text/javascript", name: "grant.mjs" }, "code"],
    [{ kind: "file", mime: "application/json", name: "package.json" }, "code"],
    [{ kind: "file", mime: "text/plain", name: "main.ts" }, "code"],
    [{ kind: "file", mime: "application/octet-stream", name: "tool.py" }, "code"],
    [{ kind: "file", mime: "text/html", name: "index.html" }, "code"],
    [{ kind: "file", mime: "image/svg+xml", name: "logo.svg" }, "code"],
    [{ kind: "file", mime: "text/csv", name: "prices.csv" }, "text"],
    [{ kind: "file", mime: "application/octet-stream", name: "run.log" }, "text"],
    [{ kind: "file", mime: "text/plain", name: "notes.txt" }, "text"],
    [{ kind: "file", mime: "text/plain", name: "NOTES" }, "text"],
    [{ kind: "file", mime: "application/pdf", name: "launch plan.pdf" }, "pdf"],
    [{ kind: "file", mime: "Application/PDF; charset=binary", name: "report" }, "pdf"],
    [{ kind: "folder", mime: "application/pdf", name: "report.pdf" }, "folder"],
    [{ kind: "file", mime: "application/octet-stream", name: "scan.PDF" }, "pdf"],
    [{ kind: "folder", mime: "inode/directory", name: "out" }, "folder"],
    [{ kind: "file", mime: "application/octet-stream", name: "archive.bin" }, "other"],
    [{ kind: "file", mime: "application/zip", name: "site.zip" }, "other"],
    [{ kind: "file", mime: "", name: "noext" }, "other"],
    [{ kind: "file", mime: "", name: "" }, "other"],
  ];
  for (const [over, want] of cases) assert.equal(previewKind(art(over)), want, JSON.stringify(over));
  // Negative: a picture-looking type never wins over a folder; text never becomes a picture.
  assert.notEqual(previewKind(art({ kind: "folder", mime: "inode/directory", name: "pics.png" })), "image");
  assert.notEqual(previewKind(art({ kind: "file", mime: "text/plain", name: "image.txt" })), "image");
  assert.equal(extOf("a.tar.gz"), "gz");
  assert.equal(extOf(".env"), "");
});

test("an HTML file opens as its rendered page, every other text file as before", () => {
  const cases: [Partial<Artifact>, ReturnType<typeof textView>][] = [
    [{ mime: "text/html", name: "index.html" }, "page"],
    [{ mime: "application/octet-stream", name: "Report.HTM" }, "page"],
    [{ mime: "text/plain", name: "page.xhtml" }, "page"],
    [{ mime: "application/xhtml+xml", name: "page.xhtml" }, "page"],
    [{ mime: "text/html; charset=utf-8", name: "export" }, "page"],
    [{ mime: "text/javascript", name: "grant.mjs" }, "code"],
    [{ mime: "text/css", name: "site.css" }, "code"],
    [{ mime: "image/svg+xml", name: "logo.svg" }, "code"],
    [{ mime: "text/markdown", name: "README.md" }, "markdown"],
    [{ mime: "text/plain", name: "notes.txt" }, "text"],
    [{ mime: "text/plain", name: "index.html.txt" }, "text"],
    [{ kind: "image", mime: "image/png", name: "shot.png" }, null],
  ];
  for (const [over, want] of cases) assert.equal(textView(art({ kind: "file", ...over })), want, JSON.stringify(over));
  // The computer's window asks the same question (desktop/src/shared/htmlFile.ts).
  assert.equal(isHtmlFile({ kind: "folder", name: "site.html", mime: "inode/directory" }), false);
  assert.equal(isHtmlFile({ path: "/out/build/index.htm" }), true);
  assert.equal(extOf("Dockerfile"), "dockerfile");
});

test("only pictures and video offer Save to Photos, and a big file waits to be asked for", () => {
  const kinds: PreviewKind[] = ["image", "video", "audio", "text", "markdown", "code", "pdf", "folder", "other"];
  assert.deepEqual(kinds.filter(canSaveToPhotos), ["image", "video"]);
  assert.deepEqual(kinds.filter(isTextPreview), ["text", "markdown", "code"]);
  assert.equal(isBig({ size: 25 * 1024 * 1024 }), false);
  assert.equal(isBig({ size: 25 * 1024 * 1024 + 1 }), true);
  assert.equal(isBig({ size: null }), false);
});

test("a row's second line: size in words, when, and the chat it came from", () => {
  assert.equal(sizeWords(0), "0 bytes");
  assert.equal(sizeWords(1), "1 byte");
  assert.equal(sizeWords(512), "512 bytes");
  assert.equal(sizeWords(12 * 1024), "12 KB");
  assert.equal(sizeWords(1536), "1.5 KB");
  assert.equal(sizeWords(3.4 * 1024 * 1024), "3.4 MB");
  assert.equal(sizeWords(3 * 1024 * 1024), "3 MB");
  assert.equal(sizeWords(1023.99 * 1024), "1 MB");
  assert.equal(sizeWords(2.5 * 1024 ** 3), "2.5 GB");
  assert.equal(sizeWords(null), "");
  assert.equal(sizeWords(-1), "");
  const now = new Date(2026, 10, 19, 12, 0).getTime();
  // How it came to be is first, so it stays in view on a narrow row, and tells apart two rows for one file.
  assert.equal(rowLine(art({ size: 12 * 1024, time: now - 2 * 3_600_000, chatTitle: "Launch plan" }), now), "Written · 12 KB · 2h · Launch plan");
  assert.equal(rowLine(art({ source: "media", size: 12 * 1024, time: now - 2 * 3_600_000, chatTitle: "Launch plan" }), now), "Sent · 12 KB · 2h · Launch plan");
  assert.equal(rowLine(art({ source: "upload", size: 512, time: now - 30_000 }), now), "Uploaded · 512 bytes · now");
  assert.equal(rowLine(art({ source: "export", size: 277, time: now - 30_000 }), now), "Exported · 277 bytes · now");
  assert.deepEqual(["tool", "media", "upload", "export"].map((source) => sourceWord(source as Artifact["source"])), ["Written", "Sent", "Uploaded", "Exported"]);
  // A source this app doesn't know (a newer computer) adds no word and breaks nothing.
  assert.equal(sourceWord("constructor" as never), "");
  assert.equal(rowLine({ kind: "file", size: 512, time: now - 30_000 }, now), "512 bytes · now");
  // A folder has no size.
  assert.equal(rowLine(art({ kind: "folder", size: null, time: now - 5 * 60_000, chatTitle: "Site" }), now), "Written · 5m · Site");
  assert.equal(rowLine(art({ size: 0, time: 0, chatTitle: "  " }), now), "Written · 0 bytes");
});

test("which spans in a message become links: only resolved ones, and MEDIA: ones as attachments", () => {
  const text = "Saved /Users/sam/a.txt and /Users/sam/missing.txt.\nMEDIA:/Users/sam/pic.png\nAgain MEDIA:/Users/sam/pic.png and `~/notes.md`";
  const spans = detectPaths(text);
  const picture = art({ id: "p1", path: "/Users/sam/pic.png", name: "pic.png", kind: "image", mime: "image/png" });
  const known = { "/Users/sam/a.txt": art(), "/Users/sam/missing.txt": null, "/Users/sam/pic.png": picture };
  const linked = linkedSpans(spans, known).map(({ span }) => text.slice(span.start, span.end));
  assert.deepEqual(linked, ["/Users/sam/a.txt", "MEDIA:/Users/sam/pic.png", "MEDIA:/Users/sam/pic.png"]);
  assert.deepEqual(linkedSpans(spans, undefined), []);
  assert.deepEqual(mediaOf(spans, known).map((each) => each.id), ["p1"]);
  assert.deepEqual(uniquePaths(spans), ["/Users/sam/a.txt", "/Users/sam/missing.txt", "/Users/sam/pic.png", "~/notes.md"]);
  // The key changes when what a link points at changes, and not otherwise.
  const before = linkKey(spans, known);
  assert.equal(linkKey(spans, { ...known }), before);
  assert.notEqual(linkKey(spans, { ...known, "~/notes.md": art({ id: "n1" }) }), before);
  assert.equal(linkKey([], known), "");
  assert.deepEqual(batches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
});

test("a message is cut at its MEDIA: attachments, so each picture is drawn where it was written", () => {
  const dir = "/opt/data/.local/share/botkins/data/copilot/session-state/54c0c38b-a7f1-4c01-8ded-5de1139a704f/files/duo/";
  // The owner's message of 2026-11-20: a heading, then the attachment on the next line.
  const text = [
    "Here are the mockups, one image each:",
    "",
    "**1. Side menu layout.** The numbers mark the order from top to bottom.",
    "MEDIA:" + dir + "01-anatomy.png",
    "",
    "**2. Closed, Home**",
    "MEDIA:" + dir + "02-closedHome.png",
    "",
    "That is all.",
  ].join("\n");
  const spans = detectPaths(text);
  const one = art({ id: "a1", name: "01-anatomy.png", kind: "image" });
  const two = art({ id: "a2", name: "02-closedHome.png", kind: "image" });
  const known: Known = { [dir + "01-anatomy.png"]: one, [dir + "02-closedHome.png"]: two };
  assert.deepEqual(messageParts(text, spans, known), [
    { kind: "text", text: "Here are the mockups, one image each:\n\n**1. Side menu layout.** The numbers mark the order from top to bottom." },
    { kind: "media", artifact: one },
    { kind: "text", text: "**2. Closed, Home**" },
    { kind: "media", artifact: two },
    { kind: "text", text: "That is all." },
  ]);
  // Nothing of the raw line is left in the text.
  assert.ok(!messageParts(text, spans, known).some((part) => part.kind === "text" && part.text.includes("MEDIA:")));
  // An attachment the computer does not know stays as the text it is; with none known, the message is whole.
  assert.deepEqual(messageParts(text, spans, { [dir + "01-anatomy.png"]: one, [dir + "02-closedHome.png"]: null }).map((part) => part.kind), ["text", "media", "text"]);
  assert.ok((messageParts(text, spans, { [dir + "01-anatomy.png"]: one }).at(-1) as { text: string }).text.includes("MEDIA:" + dir + "02-closedHome.png"));
  assert.deepEqual(messageParts(text, spans, undefined), [{ kind: "text", text }]);
  assert.deepEqual(messageParts("No files here.", [], known), [{ kind: "text", text: "No files here." }]);

  // Words beside an attachment stay, and the picture follows that line. A list mark alone is not words.
  const beside = "Here it is: MEDIA:/tmp/a.png\n- MEDIA:/tmp/b.png\n- MEDIA:/tmp/a.png\nDone";
  const a = art({ id: "a", kind: "image" });
  const b = art({ id: "b", kind: "video" });
  assert.deepEqual(messageParts(beside, detectPaths(beside), { "/tmp/a.png": a, "/tmp/b.png": b }), [
    { kind: "text", text: "Here it is:" },
    { kind: "media", artifact: a },
    { kind: "media", artifact: b },
    // The same file a second time is not drawn again.
    { kind: "text", text: "Done" },
  ]);
  // Two on one line, and a message that is nothing but an attachment.
  const pair = "MEDIA:/tmp/a.png MEDIA:/tmp/b.png";
  assert.deepEqual(messageParts(pair, detectPaths(pair), { "/tmp/a.png": a, "/tmp/b.png": b }).map((part) => part.kind), ["media", "media"]);
  // A code block is never cut: MEDIA: is not read inside one.
  const fenced = "```\nMEDIA:/tmp/a.png\n```";
  assert.deepEqual(messageParts(fenced, detectPaths(fenced), { "/tmp/a.png": a }), [{ kind: "text", text: fenced }]);

  // macOS Application Support and Windows paths with spaces on bare MEDIA: lines render as media without raw text.
  const macPath = "/Users/gordieai/Library/Application Support/Botkins/data/files/04104688/botkins-a2ui-desktop.png";
  const winPath = "C:\\Users\\Alice Smith\\AppData\\Local\\Botkins\\shot 1.png";
  const macArt = art({ id: "mac", path: macPath, name: "botkins-a2ui-desktop.png", kind: "image" });
  const winArt = art({ id: "win", path: winPath, name: "shot 1.png", kind: "image" });
  const spaced = `Ready.\nMEDIA: ${macPath}\nMEDIA: ${winPath}`;
  assert.deepEqual(messageParts(spaced, detectPaths(spaced), { [macPath]: macArt, [winPath]: winArt }), [
    { kind: "text", text: "Ready." },
    { kind: "media", artifact: macArt },
    { kind: "media", artifact: winArt },
  ]);
});

test("paths are asked 20 at a time, once per chat and path, and a failed call can be asked again", async () => {
  const calls: { chatId: string; paths: string[] }[] = [];
  let fail = false;
  const found: Record<string, Known> = {};
  let run: (() => void) | undefined;
  const resolver = new PathResolver(
    async (chatId, paths) => {
      calls.push({ chatId, paths });
      if (fail) throw new Error("offline");
      return paths.map((path) => (path.endsWith("0.txt") ? art({ id: path, path }) : null));
    },
    (chatId, known) => void (found[chatId] = known),
    (next) => void (run = next),
  );
  const many = Array.from({ length: 45 }, (_, n) => "/Users/sam/f" + n + ".txt");
  resolver.want("c1", many.slice(0, 30));
  resolver.watch("c1", many); // the first 30 again: not asked twice
  resolver.watch("c2", many.slice(0, 3));
  assert.equal(calls.length, 0, "gathered, not sent at once");
  const send = run!;
  run = undefined;
  send();
  // While the answers are on their way, the same paths are not asked again.
  resolver.want("c1", many);
  assert.equal(run, undefined, "nothing new to ask while the first calls are out");
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(calls.map((call) => [call.chatId, call.paths.length]), [["c1", 20], ["c1", 20], ["c1", 5], ["c2", 3]]);
  assert.equal(new Set(calls.filter((call) => call.chatId === "c1").flatMap((call) => call.paths)).size, 45);
  assert.equal(found.c1?.["/Users/sam/f10.txt"]?.id, "/Users/sam/f10.txt");
  assert.equal(found.c1?.["/Users/sam/f1.txt"], null);

  // Known now: wanting them again asks nothing.
  calls.length = 0;
  run = undefined;
  resolver.want("c1", many);
  assert.equal(run, undefined);
  assert.equal(calls.length, 0);

  // Recheck both missing and resolved paths, keeping the current view until the answer arrives.
  resolver.refresh();
  assert.equal(found.c1?.["/Users/sam/f1.txt"], null);
  assert.equal(found.c1?.["/Users/sam/f10.txt"]?.id, "/Users/sam/f10.txt");
  assert.ok(run, "the missing paths are asked again on their own");
  resolver.want("c1", ["/Users/sam/f1.txt", "/Users/sam/f10.txt"]); // already waiting: not asked twice
  run!();
  await new Promise((done) => setImmediate(done));
  // Each chat asks again for its own mounted paths, once each.
  const again = calls.filter((call) => call.chatId === "c1").flatMap((call) => call.paths);
  assert.ok(again.includes("/Users/sam/f1.txt"));
  assert.deepEqual(again, many);
  assert.deepEqual(calls.filter((call) => call.chatId === "c2").flatMap((call) => call.paths), many.slice(0, 3));

  // A call that fails is forgotten, so the next want asks again.
  calls.length = 0;
  fail = true;
  resolver.want("c3", ["/Users/sam/x.txt"]);
  run!();
  await new Promise((done) => setImmediate(done));
  resolver.want("c3", ["/Users/sam/x.txt"]);
  run!();
  await new Promise((done) => setImmediate(done));
  assert.equal(calls.length, 2);
  assert.equal(resolver.known("c3")?.["/Users/sam/x.txt"], undefined);

  // Another computer: nothing is kept, and a late answer is dropped.
  fail = false;
  resolver.want("c4", ["/Users/sam/late0.txt"]);
  run!();
  resolver.reset();
  await new Promise((done) => setImmediate(done));
  assert.equal(resolver.known("c4"), undefined);
});

test("refreshing one batch keeps links from the other batches until they resolve again", async () => {
  const paths = Array.from({ length: 21 }, (_, i) => `/Users/sam/pic${i}.png`);
  let version = "first";
  const last = Promise.withResolvers<Artifact[]>();
  let known: Known = {};
  const resolver = new PathResolver((_chat, batch) => {
    if (version === "next" && batch.length === 1) return last.promise;
    return Promise.resolve(batch.map((path) => art({ path, version })));
  }, (_chat, next) => { known = next; }, () => {});
  resolver.watch("c1", paths);
  resolver.flush();
  await Promise.resolve();
  version = "next";
  resolver.refresh();
  resolver.flush();
  await Promise.resolve();
  assert.equal(known[paths[0]!]!.version, "next");
  assert.equal(known[paths[20]!]?.version, "first");
  last.resolve([art({ version })]);
  await Promise.resolve();
  assert.equal(known[paths[20]!]?.version, "next");
});

test("a re-sent path refreshes mounted links and rejects a late answer from the old revision", async () => {
  const path = "/Users/sam/report.png";
  const spans = detectPaths(`MEDIA: ${path}`);
  const pending: Array<(items: Artifact[]) => void> = [];
  let known: Known = {};
  const resolver = new PathResolver((_chat, paths) => {
    assert.deepEqual(paths, [path]);
    return new Promise((resolve) => pending.push(resolve));
  }, (_chat, next) => { known = next; }, () => {});
  const stop = resolver.watch("c1", [path]);
  resolver.flush();
  pending[0]!([art({ path, version: "one" })]);
  await Promise.resolve();
  const key = linkKey(spans, known);
  resolver.refresh();
  resolver.flush();
  resolver.refresh();
  resolver.flush();
  pending[2]!([art({ path, version: "two" })]);
  await Promise.resolve();
  pending[1]!([art({ path, version: "one" })]);
  await Promise.resolve();
  assert.notEqual(linkKey(spans, known), key);
  assert.equal(mediaOf(spans, known)[0]?.version, "two");
  stop();
  resolver.refresh();
  resolver.flush();
  assert.equal(pending.length, 3, "no requests for offscreen history");
});

// ---- the calls as a phone's call would arrive at the demo computer

test("the demo computer lists, pages, filters, opens folders and reads in pieces, through the link's checks", async () => {
  const backend = new MockBackend({ speed: 0.05 });
  assert.ok(backend.capabilities.includes("artifacts-v1"));
  const call = (method: string, args: unknown[]) => backend.call(method, remoteArgs(method, args)) as Promise<any>;

  const first = (await call("artifacts.list", [{ botId: "bot-mira" }])) as ArtifactPage;
  assert.equal(first.items.length, 50);
  assert.ok(first.nextCursor);
  for (let n = 1; n < first.items.length; n++) assert.ok(first.items[n - 1]!.time >= first.items[n]!.time, "newest first");
  const second = (await call("artifacts.list", [{ botId: "bot-mira", cursor: first.nextCursor }])) as ArtifactPage;
  assert.ok(second.items.length > 0);
  assert.equal(second.nextCursor, null);
  const all = [...first.items, ...second.items];
  assert.equal(new Set(all.map((each) => each.id)).size, all.length, "no artifact on two pages");

  // Each kind of file the demo makes gets the preview it should.
  const byName = (name: string) => all.find((each) => each.name === name)!;
  assert.equal(previewKind(byName("README.md")), "markdown");
  assert.equal(previewKind(byName("grant.mjs")), "code");
  assert.equal(previewKind(byName("launch plan.pdf")), "pdf");
  assert.equal(previewKind(byName("prices.csv")), "text");
  assert.equal(previewKind(byName("standup tone.wav")), "audio");
  assert.equal(previewKind(byName("archive.bin")), "other");
  assert.equal(previewKind(byName("out")), "folder");
  assert.ok(all.some((each) => previewKind(each) === "image"));
  assert.equal(byName("launch plan.pdf").chatId, undefined);

  // The filters, as the phone sends them, match the phone's own predicate.
  for (const filter of ["files", "media"] as const) {
    const page = (await call("artifacts.list", [{ botId: "bot-mira", kind: kindOf(filter) }])) as ArtifactPage;
    assert.ok(page.items.length > 0, filter);
    assert.ok(page.items.every((each) => inFilter(filter, each)), filter);
  }

  // A folder lists what is directly in it.
  const inside = (await call("artifacts.list", [{ botId: "bot-mira", folder: byName("out").id }])) as ArtifactPage;
  assert.deepEqual(inside.items.map((each) => each.name).sort(), ["assets", "index.html", "notes.txt"]);

  // Read in pieces: the first small piece names the file; text shows from the first 512 KB.
  const readme = byName("README.md");
  const head = (await call("artifacts.read", [readme.id, { length: 1 }])) as ArtifactChunk;
  assert.equal(head.artifact.id, readme.id);
  assert.ok(head.artifact.version);
  assert.equal(head.artifact.version, readme.version);
  assert.equal(head.offset, 0);
  const whole = (await call("artifacts.read", [readme.id, { offset: 0, length: TEXT_LIMIT }])) as ArtifactChunk;
  assert.equal(Buffer.from(whole.data, "base64").length, readme.size);
  // Piece by piece, the way a download appends them.
  const pieces: Buffer[] = [];
  for (let offset: number | null = 0; offset !== null; ) {
    const piece = (await call("artifacts.read", [readme.id, { offset, length: 1000 }])) as ArtifactChunk;
    pieces.push(Buffer.from(piece.data, "base64"));
    offset = piece.nextOffset;
  }
  assert.equal(Buffer.concat(pieces).length, readme.size);
  assert.equal(Buffer.concat(pieces).toString("base64"), whole.data);
  const saved = await call("artifacts.saveMarkdown", [readme.id, { version: readme.version, markdown: "# Changed\n" }]);
  const edited = await call("artifacts.read", [readme.id]);
  assert.equal(edited.artifact.version, saved.version);
  assert.equal(Buffer.from(edited.data, "base64").toString(), "# Changed\n");

  const thumb = await call("artifacts.thumbnail", [all.find((each) => each.kind === "image")!.id, { size: 160 }]);
  assert.ok(thumb?.data && thumb.mime.startsWith("image/"));
  assert.equal(await call("artifacts.thumbnail", [readme.id, { size: 160 }]), null);

  // A chat's paths resolve in the order asked; an unknown one is null.
  const pictured = all.find((each) => each.kind === "image" && each.chatId)!;
  const resolved = await call("artifacts.resolve", [{ chatId: pictured.chatId, paths: [pictured.path, "/Users/demo/nothing.txt"] }]);
  assert.equal(resolved.items[0]?.id, pictured.id);
  assert.equal(resolved.items[1], null);
});

test("groupGalleryParts groups 2+ consecutive visual items into a gallery while keeping text and files separate", () => {
  const img1 = art({ id: "i1", path: "/Users/sam/1.png", name: "1.png", kind: "image", mime: "image/png" });
  const vid1 = art({ id: "v1", path: "/Users/sam/2.mp4", name: "2.mp4", kind: "video", mime: "video/mp4" });
  const img2 = art({ id: "i2", path: "/Users/sam/3.jpg", name: "3.jpg", kind: "image", mime: "image/jpeg" });
  const pdf = art({ id: "p1", path: "/Users/sam/doc.pdf", name: "doc.pdf", kind: "file", mime: "application/pdf" });

  assert.equal(isVisualMedia(img1), true);
  assert.equal(isVisualMedia(vid1), true);
  assert.equal(isVisualMedia(pdf), false);

  const grouped = groupGalleryParts([
    { kind: "text", text: "Check these out:" },
    { kind: "media", artifact: img1 },
    { kind: "media", artifact: vid1 },
    { kind: "media", artifact: img2 },
    { kind: "media", artifact: pdf },
    { kind: "text", text: "And one more:" },
    { kind: "media", artifact: img1 },
  ]);

  assert.equal(grouped.length, 5);
  assert.equal(grouped[0]?.kind, "text");
  assert.equal(grouped[1]?.kind, "gallery");
  if (grouped[1]?.kind === "gallery") assert.deepEqual(grouped[1].items.map((x) => x.id), ["i1", "v1", "i2"]);
  assert.equal(grouped[2]?.kind, "media");
  if (grouped[2]?.kind === "media") assert.equal(grouped[2].artifact.id, "p1");
  assert.equal(grouped[3]?.kind, "text");
  assert.equal(grouped[4]?.kind, "media");

  // visualMediaFromParts returns unique visual items in order across the entire message.
  const allVisual = visualMediaFromParts([
    { kind: "media", artifact: img1 },
    { kind: "text", text: "middle" },
    { kind: "media", artifact: pdf },
    { kind: "media", artifact: vid1 },
    { kind: "media", artifact: img1 },
  ]);
  assert.deepEqual(allVisual.map((x) => x.id), ["i1", "v1"]);
});

test("All › Files opens without a bot id: the page picks one and never waits on an empty id", async () => {
  const { artifactsBot } = await import("../src/features/artifacts/logic");
  const bots = [{ id: "p" }, { id: "h", hidden: true }, { id: "b" }];
  assert.equal(artifactsBot({ given: "x", bots }), "x", "a bot's page keeps its bot");
  assert.equal(artifactsBot({ bots }), "p", "no bot given: the primary");
  assert.equal(artifactsBot({ home: "b", bots }), "b", "the first tab's bot");
  assert.equal(artifactsBot({ home: "h", bots }), "p", "never a hidden one");
  assert.equal(artifactsBot({ home: "gone", picked: "b", bots }), "b", "a bot picked on the page wins");
  assert.equal(artifactsBot({ picked: "gone", bots }), "p");
  assert.equal(artifactsBot({ bots: [] }), "", "no bots: an empty state, not a spinner");
  // The route All › Files opens takes no bot.
  const { PLACES } = await import("../src/features/all/places");
  assert.equal(PLACES.find((place) => place.id === "files")?.route, "/artifacts");
});

// A file read in pieces, as artifacts.read answers: nextOffset is null once the file ends.
const reader = (size: number, piece = 512 * 1024) => async (offset: number, length: number) => {
  const end = Math.min(size, offset + Math.min(length, piece));
  return { data: new Uint8Array(end - offset).fill(60), nextOffset: end < size ? end : null };
};

test("an HTML file is drawn as a page only from its whole file", async () => {
  for (const [size, whole] of [[10, true], [PAGE_LIMIT - 1, true], [PAGE_LIMIT, true], [PAGE_LIMIT + 1, false], [PAGE_LIMIT * 3, false]] as const) {
    const read = await readWholePage(reader(size));
    assert.equal(read.whole, whole, String(size));
    assert.equal(read.bytes.length, Math.min(size, PAGE_LIMIT), String(size));
  }
  // A reply that makes no progress ends the read as incomplete, never as a whole page.
  assert.equal((await readWholePage(async (offset) => ({ data: new Uint8Array(0), nextOffset: offset }))).whole, false);
});

test("Open on the computer shows an HTML file's page, and opens every other file as before", () => {
  assert.equal(openRoute({ name: "report.html", path: "/out/report.html", mime: "text/html" }, false), "preview");
  assert.equal(openRoute({ name: "report.htm" }, true), "preview");
  assert.equal(openRoute({ name: "notes.txt", mime: "text/plain" }, false), "path");
  assert.equal(openRoute({ name: "notes.txt", mime: "text/plain" }, true), "copy");
  assert.equal(openRoute({ name: "a.html", url: "https://claude.ai/x" }, false), "link");
});

test("a file a chat named keeps being read from this computer when it is opened again", () => {
  const chatFile = { id: "path:/work/report.html", name: "report.html" };
  const listed = { id: "a1", name: "notes.txt" };
  let pick = pickArtifact({ item: null, local: false, localIds: new Set<string>() }, chatFile, true);
  assert.deepEqual([pick.item, pick.local], [chatFile, true]);
  // Open (or a row, or a right-click) picks it again without saying where it is from.
  pick = pickArtifact(pick, chatFile);
  assert.equal(pick.local, true);
  pick = pickArtifact(pick, listed);
  assert.equal(pick.local, false);
  assert.equal(pickArtifact(pick, chatFile).local, true, "and back again");
  assert.equal(pickArtifact(pick, null).item, null);
});

const blendHex = (fg: string, bg: string, alpha: number) => {
  const ch = (hex: string, i: number) => parseInt(hex.slice(i, i + 2), 16);
  return "#" + [1, 3, 5]
    .map((i) => Math.round(ch(fg, i) * alpha + ch(bg, i) * (1 - alpha)).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
};

test("MediaCarousel renders a bordered pill bar whose active and inactive dots meet 3:1 contrast in every theme", async () => {
  let currentColors: Colors = THEMES[0].light;
  const icon = () => el("Icon");
  const TouchTargets = createContext<{ claim: unknown } | null>(null);
  const { MediaCarousel } = phoneModule("../src/features/artifacts/ArtifactBits.tsx", {
    "@/ui/touchTargets": { TouchTargets },
    "../chat/GifMedia": { useGifMotion: () => ({ visible: true, play: false }) },
    "expo-image": { Image: "Image" },
    "lucide-react-native": { CircleAlert: icon, File: icon, FileCode: icon, FileText: icon, Film: icon, Folder: icon, Image: icon, Maximize2: icon, Music: icon, Package: icon, Play: icon, Share: icon },
    "react-native": { View: "View", FlatList: (props: Record<string, unknown>) => el("FlatList", props) },
    "@/state/files": { shareLocalFile: async () => {} },
    "@/state/hooks": { useCapability: () => true },
    "@/ui": {
      Group: "Group",
      IconTile: "IconTile",
      Label: "Label",
      Row: "Row",
      T: "T",
      Tap: "Tap",
      radius: { pill: 999, md: 12, lg: 16 },
      space: { xs: 4, sm: 8, md: 12 },
      useTheme: () => ({ colors: currentColors }),
    },
    "./NativeVideo": { NativeVideo: "NativeVideo" },
    "./data": {
      download: async () => "file:///cache/clip.mp4",
      openArtifact: () => {},
      openArtifactList: () => {},
      openMediaGallery: () => {},
      stopDownload: () => {},
      useArtifactList: () => ({ items: [] }),
      useDownload: () => undefined,
      useInlinePicture: () => ({ uri: null, settled: true }),
      useThumbnail: () => null,
    },
  });

  const items = [
    art({ id: "p1", path: "/Users/sam/1.png", name: "1.png", kind: "image", mime: "image/png" }),
    art({ id: "p2", path: "/Users/sam/2.png", name: "2.png", kind: "image", mime: "image/png" }),
    art({ id: "p3", path: "/Users/sam/3.png", name: "3.png", kind: "image", mime: "image/png" }),
  ];

  const failures: string[] = [];
  for (const theme of THEMES) {
    for (const mode of ["light", "dark"] as const) {
      currentColors = theme[mode];
      const mounted = await mount(el(MediaCarousel, { items }));
      try {
        const pill = mounted.root.root.findAllByType("View" as never).find((v) => {
          const s = v.props.style as Record<string, unknown> | undefined;
          return s?.flexDirection === "row" && Array.isArray(v.children) && v.children.length === items.length;
        });
        assert.ok(pill, `${theme.id} ${mode}: carousel dot pill container not found`);
        const pillStyle = pill.props.style as { backgroundColor?: string; borderColor?: string; borderWidth?: number };
        assert.match(pillStyle.backgroundColor ?? "", /^#[0-9A-F]{6}$/i, `${theme.id} ${mode}: pill needs opaque background`);
        assert.ok((pillStyle.borderWidth ?? 0) >= 1 && pillStyle.borderColor, `${theme.id} ${mode}: pill needs visible border`);

        const dots = pill.findAllByType("View" as never).filter((v) => v !== pill);
        assert.equal(dots.length, items.length);
        for (const [idx, dot] of dots.entries()) {
          const s = dot.props.style as { backgroundColor: string; opacity?: number };
          const effective = blendHex(s.backgroundColor, pillStyle.backgroundColor!, s.opacity ?? 1);
          const ratio = contrast(effective, pillStyle.backgroundColor!);
          if (ratio < 3) failures.push(`${theme.id} ${mode} dot[${idx}]: ${ratio.toFixed(2)}:1`);
        }
      } finally {
        await mounted.unmount();
      }
    }
  }
  assert.deepEqual(failures, []);

  // In a chat the carousel says a sideways swipe on it is its own, so it never moves between bots.
  const claims: unknown[] = [];
  const mounted = await mount(el(TouchTargets, { value: { claim: (_event: unknown, claim: unknown) => void claims.push(claim) } as never }, el(MediaCarousel, { items })));
  mounted.root.root.findByType("FlatList" as never).props.onTouchStart({ nativeEvent: {} });
  await mounted.unmount();
  assert.deepEqual(claims, [{ own: true }]);
});

test("extended video extensions classify as visual video media and clampVideoRatio bounds aspect ratios", () => {
  for (const ext of ["mp4", "mov", "m4v", "webm", "mkv", "avi", "ogv", "3gp"]) {
    const item = art({ kind: "file", mime: "application/octet-stream", name: `clip.${ext}` });
    assert.equal(previewKind(item), "video", ext);
    assert.equal(isVisualMedia(item), true, ext);
  }
  assert.equal(clampVideoRatio(1920, 1080), 1920 / 1080);
  assert.equal(clampVideoRatio(1080, 1920), 9 / 16);
  assert.equal(clampVideoRatio(400, 2000), 9 / 16);
  assert.equal(clampVideoRatio(4000, 400), 21 / 9);
  assert.equal(clampVideoRatio(0, 100), 16 / 10);
  assert.equal(clampVideoRatio(Number.NaN, 100), 16 / 10);
});

test("mobile activeMedia pauses the previous video when a new one starts playing", () => {
  let stoppedA = 0;
  let stoppedB = 0;
  const stopA = () => { stoppedA++; };
  const stopB = () => { stoppedB++; };
  claimMobileMedia(stopA);
  claimMobileMedia(stopA);
  assert.equal(stoppedA, 0);
  claimMobileMedia(stopB);
  assert.equal(stoppedA, 1);
  assert.equal(stoppedB, 0);
  releaseMobileMedia(stopA);
  stopActiveMobileMedia();
  assert.equal(stoppedB, 1);
  stopActiveMobileMedia();
  assert.equal(stoppedB, 1);
});

test("InlineMedia plays videos inline via NativeVideo on tap instead of navigating away, and Expand opens gallery", async () => {
  const icon = () => el("Icon");
  const downloaded: string[] = [];
  const galleryOpens: string[] = [];
  let cachedUri: string | undefined;
  const { InlineMedia } = phoneModule("../src/features/artifacts/ArtifactBits.tsx", {
    "../chat/GifMedia": { useGifMotion: () => ({ visible: true, play: false }) },
    "expo-image": { Image: "Image" },
    "lucide-react-native": { CircleAlert: icon, File: icon, FileCode: icon, FileText: icon, Film: icon, Folder: icon, Image: icon, Maximize2: icon, Music: icon, Package: icon, Play: icon, Share: icon },
    "react-native": { View: "View", FlatList: (props: Record<string, unknown>) => el("FlatList", props) },
    "@/state/files": { shareLocalFile: async () => {} },
    "@/state/hooks": { useCapability: () => true },
    "@/ui": {
      Group: "Group",
      IconTile: "IconTile",
      Label: "Label",
      Row: "Row",
      T: "T",
      Tap: "Tap",
      radius: { pill: 999, md: 12, lg: 16 },
      space: { xs: 4, sm: 8, md: 12 },
      useTheme: () => ({ colors: THEMES[0].light }),
    },
    "./NativeVideo": { NativeVideo: "NativeVideo" },
    "./data": {
      download: async (item: Artifact) => { downloaded.push(item.id); return "file:///cache/demo.mp4"; },
      openArtifact: () => {},
      openArtifactList: () => {},
      openMediaGallery: (list: Artifact[]) => { galleryOpens.push(list[0]!.id); },
      stopDownload: () => {},
      useArtifactList: () => ({ items: [] }),
      useDownload: () => cachedUri ? { progress: 1, uri: cachedUri } : undefined,
      useInlinePicture: () => ({ uri: null, settled: true }),
      useThumbnail: () => "data:image/jpeg;base64,AA==",
    },
  });

  const video = art({ id: "v1", path: "/Users/sam/demo.mp4", name: "demo.mp4", kind: "video", mime: "video/mp4", size: 2_000_000 });
  cachedUri = "file:///cache/demo.mp4";
  const mounted = await mount(el(InlineMedia, { artifact: video, gallery: [video] }));
  try {
    // Initially shows poster with Play button and no NativeVideo mounted yet.
    assert.equal(mounted.root.root.findAllByType("NativeVideo" as never).length, 0);
    const playTap = mounted.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityLabel === "Play demo.mp4");
    assert.ok(playTap, "Play button should be rendered");

    // Tapping Play mounts NativeVideo inline without opening the fullscreen gallery.
    const { act } = await import("react");
    await act(async () => {
      playTap.props.onPress();
    });
    const players = mounted.root.root.findAllByType("NativeVideo" as never);
    assert.equal(players.length, 1);
    assert.equal(players[0]!.props.uri, "file:///cache/demo.mp4");
    assert.equal(players[0]!.props.inline, true);
    assert.equal(players[0]!.props.autoPlay, true);
    assert.deepEqual(galleryOpens, []);

    // Tapping Expand opens the fullscreen gallery.
    const expandTap = mounted.root.root.findAllByType("Tap" as never).find((node) => node.props.accessibilityLabel === "Open demo.mp4 in gallery");
    assert.ok(expandTap, "Expand button should be rendered");
    await act(async () => {
      expandTap.props.onPress();
    });
    assert.deepEqual(galleryOpens, ["v1"]);
  } finally {
    await mounted.unmount();
  }
});
