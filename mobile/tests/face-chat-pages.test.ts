// One chat and the page beside it through every posture (src/features/face/layout/ChatPages.tsx): the
// chat, its draft and the open pages are the same instances wherever they are drawn. And what a chat
// keeps when Android throws the whole app away (src/features/chat/split.ts, src/state/keptChats.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el, useEffect, useState } from "react";
import { faceLayout, type WorkPurpose } from "../src/features/face/layout/geometry";
import type { WindowBox } from "../src/ui/duoLayout";
import { type NativeFoldState, shapeOf } from "../src/ui/shape";
import devices from "./fixtures/face-devices.json";
import { rootLeft, takeLastPlace } from "../src/state/lastPlace";
import { mount, phoneModule } from "./render-phone";

function windowOf(id: string, rail?: "left" | "right"): WindowBox {
  const d = devices.find((one) => one.id === id)!;
  const side = rail ?? d.rail;
  const insets = { top: 0, bottom: 0, left: side === "left" ? 84 : 0, right: side === "right" ? 84 : 0 };
  const fold = d.hinge && { x: d.hinge[0]!, y: d.hinge[1]!, width: d.hinge[2]!, height: d.hinge[3]! };
  return { width: d.w, height: d.h, insets, shape: shapeOf({ width: d.w, height: d.h, insets, native: { hinge: fold ? "partial" : "open", fold, window: { width: d.w, height: d.h } } as NativeFoldState }) };
}

function load() {
  const backs: [() => void, boolean][] = [];
  const { ChatPages } = phoneModule("../src/features/face/layout/ChatPages", {
    "react-native": { I18nManager: { isRTL: false }, Pressable: "Pressable", View: "View", StyleSheet: { absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 } } },
    "react-native-reanimated": {
      __esModule: true, default: { View: "AnimatedView" }, cancelAnimation() {}, Easing: { bezier: () => 0 }, FadeIn: { duration: () => undefined },
      useAnimatedStyle: (run: () => unknown) => run(), useSharedValue: (value: number) => useState({ value })[0], withTiming: (value: number) => value,
    },
    "@/ui": { useBackLayer: (_: string, run: () => void, on: boolean) => backs.push([run, on]), useMotion: () => false, useTheme: () => ({ colors: { canvas: "#fff", scrim: "#0008" } }) },
    "@/ui/Screen": { WorkPage: createContext(undefined) },
    "@/ui/SwipeAway": { SwipeAway: "SwipeAway" },
  });
  return { ChatPages, backs };
}

const born: string[] = [], gone: string[] = [];
function Held({ name }: { name: string }) {
  const [text, setText] = useState("");
  useEffect(() => {
    born.push(name);
    return () => void gone.push(name);
  }, [name]);
  return el("Held", { name, text, write: setText });
}
const flat = (style: unknown): Record<string, number> => Object.assign({}, ...(Array.isArray(style) ? style.flat(9).filter(Boolean) : [style]));

test("a chat with its draft, a log and a proof stays one instance through every posture", async (t) => {
  born.length = gone.length = 0;
  const { ChatPages, backs } = load();
  const chat = el(Held, { name: "chat" });
  let closed = 0;
  const pages = (keys: string[]) => keys.map((key) => ({ key, node: el(Held, { name: key }), close: () => closed++ }));
  const draw = (box: WindowBox, keys: string[], more: object = {}, purpose: WorkPurpose = "document") => el(ChatPages, {
    box, layout: faceLayout(box, keys.length ? purpose : undefined), typing: false, active: true, hidden: false, pages: pages(keys), resting: el("Resting"), chat, ...more });
  const screen = await mount(draw(windowOf("dp"), ["activity"]));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const held = (name: string) => tree.findAllByType("Held" as never).find((node) => node.props.name === name)!;
  await act(async () => { held("chat").props.write("a draft with a caret in the middle"); held("activity").props.write("open at step 3"); });
  const same = (label: string) => {
    assert.equal(held("chat").props.text, "a draft with a caret in the middle", label);
    assert.equal(held("activity").props.text, "open at step 3", label);
  };
  const path = [["dp"], ["dl"], ["openl"], ["book"], ["book", "left"], ["table"], ["openp"], ["openl", "left"], ["ios"], ["iosl"], ["tabl"], ["tabp"], ["android"], ["dp"]] as const;
  for (const [id, rail] of path) {
    await act(async () => screen.root.update(draw(windowOf(id, rail as "left"), ["activity"])));
    same(id);
    const modal = tree.findAllByProps({ accessibilityViewIsModal: true }).length > 0;
    assert.equal(modal, !["openl", "book", "table", "tabl"].includes(id), id + ": over the chat only where two pages don't fit");
  }
  // A profile in front of the log, the keyboard up in tabletop, a request over an overlay: the log waits.
  await act(async () => screen.root.update(draw(windowOf("book"), ["activity", "profile"])));
  same("behind a profile");
  await act(async () => screen.root.update(draw(windowOf("table"), ["activity"], { typing: true })));
  same("typing in tabletop");
  assert.equal(backs.at(-1)![1], false, "Back is the keyboard's while the page is parked");
  await act(async () => screen.root.update(draw(windowOf("dp"), ["activity"], { hidden: true })));
  same("under a request");
  assert.deepEqual(born, ["chat", "activity", "profile"]);
  assert.deepEqual(gone, ["profile"]);
  await act(async () => screen.root.update(draw(windowOf("dp"), ["activity"])));
  backs.at(-1)![0]();
  tree.findByProps({ accessibilityLabel: "Dismiss chat work" }).props.onPress();
  assert.equal(closed, 2);
});

test("the chat and the page beside it stand on their own sides of the fold", async (t) => {
  const { ChatPages } = load();
  for (const [id, rail] of [["book", "right"], ["book", "left"], ["table", undefined], ["openl", "left"], ["tabl", undefined]] as const) {
    const box = windowOf(id, rail);
    const layout = faceLayout(box, "document");
    const screen = await mount(el(ChatPages, { box, layout, typing: false, active: true, hidden: false, chat: el("Chat"), pages: [{ key: "a", node: el("Work"), close() {} }] }));
    t.after(screen.unmount);
    const views = screen.root.root.findAllByType("View" as never).map((node) => flat(node.props.style)).filter((s) => s.position === "absolute" && s.width);
    // The container already starts after the left rail: it is charged once.
    assert.deepEqual(views.map((s) => [s.left! + box.insets.left, s.width]), [[layout.chat.x, layout.chat.width], [layout.work!.x, layout.work!.width]], id);
    if (id === "table") assert.deepEqual([views[0]!.top, views[1]!.height], [486, 465]);
  }
});

test("an HTML file fills the chat's room, keeps its place through every posture, and no swipe closes it", async (t) => {
  born.length = gone.length = 0;
  const { ChatPages, backs } = load();
  const draw = (id: string) => {
    const box = windowOf(id);
    box.insets.top = 20;
    return el(ChatPages, { box, layout: faceLayout(box), typing: false, active: true, hidden: false, chat: el(Held, { name: "chat" }), pages: [{ key: "html:a", node: el(Held, { name: "page" }), close() {}, full: true }] });
  };
  const screen = await mount(draw("dp"));
  t.after(screen.unmount);
  for (const id of ["dp", "openl", "book", "table", "openp", "dp"]) {
    await act(async () => screen.root.update(draw(id)));
    assert.equal(screen.root.root.findAllByType("SwipeAway" as never).length, 0, id);
    assert.equal(screen.root.root.findAllByProps({ accessibilityLabel: "Dismiss chat work" }).length, 0, id);
    const holder = screen.root.root.findAllByType("View" as never).map((node) => flat(node.props.style)).at(-1)!;
    assert.ok(!holder.paddingTop && !holder.paddingBottom, id);
    assert.equal(backs.at(-1)![1], true, "Back closes it");
  }
  assert.deepEqual([born, gone], [["chat", "page"], []]);
});

test("a resting page shows only beside a fold", async (t) => {
  const { ChatPages } = load();
  for (const d of devices) {
    const box = windowOf(d.id);
    const screen = await mount(el(ChatPages, { box, layout: faceLayout(box), typing: false, active: true, hidden: false, chat: el("Chat"), pages: [], resting: el("Resting") }));
    t.after(screen.unmount);
    assert.equal(screen.root.root.findAllByType("Resting" as never).length, d.hinge ? 1 : 0, d.id);
  }
});

test("a page over the chat starts under its face, and a resting page's color fills its side", async (t) => {
  const { ChatPages } = load();
  for (const [id, clear] of [["dp", 60], ["openp", 60], ["ios", 60], ["iosl", 44]] as const) {
    const box = windowOf(id);
    box.insets.top = 20;
    const screen = await mount(el(ChatPages, { box, layout: faceLayout(box), typing: false, active: true, hidden: false, chat: el("Chat"), pages: [{ key: "a", node: el("Work"), close() {} }] }));
    t.after(screen.unmount);
    assert.ok(flat(screen.root.root.findByProps({ accessibilityViewIsModal: true }).props.style).paddingTop! >= 20 + clear, id);
  }
  const box = windowOf("table");
  const draw = (pages: object[]) => el(ChatPages, { box, layout: faceLayout(box), typing: false, active: true, hidden: false, chat: el("Chat"), pages, resting: el("Resting"), restingFill: "#ff9dbd" });
  const screen = await mount(draw([]));
  t.after(screen.unmount);
  const fills = () => screen.root.root.findAllByType("View" as never).map((node) => (flat(node.props.style) as { backgroundColor?: string }).backgroundColor);
  assert.ok(fills().includes("#ff9dbd"));
  await act(async () => screen.root.update(draw([{ key: "a", node: el("Work"), close() {} }])));
  assert.ok(!fills().includes("#ff9dbd"), "an open page has the ordinary canvas");
});

test("a page opens beside its own chat, and as its sheet anywhere else", () => {
  const pushed: { pathname: string }[] = [];
  const { holdBeside, openActivity, openChatModel, openFaceProfile } = phoneModule("../src/features/face/layout/beside", { "expo-router": { router: { push: (to: never) => pushed.push(to) } } });
  const opened: object[] = [];
  openFaceProfile("glory");
  const release = holdBeside({ chatId: "c1", open: (page: object) => opened.push(page) });
  openFaceProfile("glory");
  openChatModel("c1");
  openActivity("c1", "r1", "s1");
  openChatModel("c2");
  release();
  openActivity("c1", "r1");
  assert.deepEqual(opened, [{ kind: "profile", bot: "glory" }, { kind: "model" }, { kind: "activity", runId: "r1", stepId: "s1" }]);
  assert.deepEqual(pushed.map((to) => to.pathname), ["/face-profile", "/chat/model", "/chat/activity"]);
});

/** A phone's disk, and the app started on it as often as needed. */
function phone() {
  const disk = new Map<string, string>();
  class File {
    path: string;
    constructor(...parts: (string | { path: string })[]) { this.path = parts.map((part) => typeof part === "string" ? part : part.path).join("/"); }
    get name() { return this.path.split("/").at(-1)!; }
    get uri() { return this.path; }
    get exists() { return disk.has(this.path); }
    get parentDirectory() { return new Directory(this.path.split("/").slice(0, -1).join("/")); }
    delete() { disk.delete(this.path); }
    writeSync(text: string) { disk.set(this.path, text); }
    textSync() { return disk.get(this.path)!; }
    moveSync(to: File) { disk.set(to.path, disk.get(this.path)!); disk.delete(this.path); }
  }
  class Directory extends File {
    get exists() { return [...disk.keys()].some((key) => key.startsWith(this.path + "/")); }
    create() {}
    delete() { for (const key of [...disk.keys()]) if (key.startsWith(this.path + "/")) disk.delete(key); }
  }
  const state = { pairing: { serverId: "desk" } as object | null, parts: { meta: {} as object }, hostedDemo: false, unified: false, unifiedHosts: [] as object[] };
  let heard = new Set<() => void>();
  /** The computer says something new. */
  const tell = (change: Partial<typeof state>) => {
    Object.assign(state, change);
    for (const listener of [...heard]) listener();
  };
  const start = () => {
    heard = new Set();
    const subscribe = (listener: () => void) => { heard.add(listener); return () => void heard.delete(listener); };
    const kept = phoneModule("../src/state/keptChats", { "expo-file-system": { File, Directory, Paths: { cache: "cache" } }, "./store": { useApp: { getState: () => state, subscribe } } });
    const split = phoneModule("../src/features/chat/split", { "@/state/link": { primeChat() {} }, "@/state/keptChats": kept });
    const continuity = phoneModule("../src/features/chat/continuity", { "@/state/store": { onComputerChange() {} }, "./split": split });
    return { kept, split, continuity };
  };
  return { disk, state, start, tell, listening: () => heard.size };
}

test("Android recreation brings back the draft, its files, the caret, the open page, logs and reading place", () => {
  const { disk, state, start } = phone();
  const first = start();
  first.continuity.draftStore("c1").setState("half a thought");
  first.continuity.quoteStore("c1").setState("quoted");
  first.split.keepDraft("c1", { files: [{ key: "f", name: "a.png", status: "done" }] });
  const place = { caret: [5, 7], work: { key: "panes", panel: "p1" }, page: { kind: "profile", bot: "glory" }, row: { key: "message:9", into: 0.4 }, folds: { "live:c1:r1": true } };
  first.split.keepPlace("c1", place);
  first.kept.flushKept();
  assert.ok(![...disk.keys()].some((key) => key.includes("c1")), "a chat's name is not in a file name");

  const second = start();
  assert.equal(second.continuity.draftStore("c1").getState(), "half a thought");
  assert.equal(second.continuity.quoteStore("c1").getState(), "quoted");
  assert.equal(second.split.drafts.get("c1").files[0].name, "a.png");
  assert.deepEqual(second.split.places.get("c1"), place);
  assert.equal(second.continuity.draftStore("c2").getState(), "", "another chat has its own");

  // Sent: written at once, so it can't come back.
  second.split.drafts.get("c1");
  second.continuity.draftStore("c1").setState("");
  second.continuity.quoteStore("c1").setState("");
  second.split.keepDraft("c1", { files: [] });
  second.split.leavePlace("c1");
  assert.equal(start().continuity.draftStore("c1").getState(), "");

  // Another person on this computer, a member with no name yet, and a demo never read or write the owner's.
  const third = start();
  third.continuity.draftStore("c1").setState("mine");
  third.kept.flushKept();
  state.parts.meta = { you: { kind: "member", memberId: "m1" } };
  assert.equal(start().continuity.draftStore("c1").getState(), "");
  state.parts.meta = {};
  state.pairing = { serverId: "desk", member: {} };
  assert.equal(start().continuity.draftStore("c1").getState(), "");
  state.pairing = { serverId: "desk" };
  start().kept.forgetKeptChats("desk");
  assert.equal(disk.size, 0, "unpairing removes them");
});

test("a sent message leaves the disk at once, also while the chat keeps a place", () => {
  const { disk, state, start } = phone();
  const all = () => [...disk.values()].join();
  const app = start();
  const text = app.continuity.draftStore("c1");
  text.setState("secret");
  app.split.keepDraft("c1", { files: [{ key: "f", name: "secret.png", status: "done" }] });
  app.split.keepPlace("c1", { caret: [6, 6], page: { kind: "model" } });
  app.kept.flushKept();
  assert.match(all(), /secret/);
  // No timer runs between here and the app being thrown away. The text goes first, then the files.
  text.setState("");
  assert.doesNotMatch(all(), /"text":"secret"/);
  app.split.keepDraft("c1", { files: [] });
  assert.doesNotMatch(all(), /secret/);
  const next = start();
  assert.equal(next.continuity.draftStore("c1").getState(), "");
  assert.deepEqual(next.split.places.get("c1").page, { kind: "model" }, "the place stays");

  // A reconnect loses who the member is for a moment. What they send then goes from the disk too.
  state.pairing = { serverId: "desk", member: true };
  state.parts = { meta: { you: { kind: "member", memberId: "m1" } } };
  const member = start();
  member.continuity.draftStore("c1").setState("secret");
  member.kept.flushKept();
  state.parts = { meta: {} };
  member.continuity.draftStore("c1").setState("");
  assert.doesNotMatch(all(), /secret/);
});

test("a member's draft comes back when the computer says late who they are", () => {
  const { disk, state, start, tell, listening } = phone();
  const you = { meta: { you: { kind: "member", memberId: "m1" } } };
  const file = (key: string) => ({ key, name: key, status: "done" });
  state.pairing = { serverId: "desk", member: true };
  state.parts = you;
  const first = start();
  first.continuity.draftStore("c1").setState("saved");
  first.continuity.quoteStore("c1").setState("saved quote");
  first.split.keepDraft("c1", { files: [file("a")] });
  first.continuity.draftStore("c2").setState("other chat");
  first.kept.flushKept();
  const saved = new Map(disk);

  // Opened, typed in and attached to before the identity arrives: the disk keeps what it had.
  state.parts = { meta: {} };
  const app = start();
  const text = app.continuity.draftStore("c1"), quote = app.continuity.quoteStore("c1"), other = app.continuity.draftStore("c2");
  assert.equal(text.getState(), "");
  text.setState("typed since");
  app.split.keepDraft("c1", { files: [file("b")] });
  app.kept.flushKept();
  assert.deepEqual(disk, saved);
  tell({});
  assert.equal(text.getState(), "typed since", "still nobody's");

  const shown: string[][] = [];
  app.split.onLateDraft((id: string, draft: { files?: { key: string }[] }) => shown.push([id, ...(draft.files ?? []).map((one) => one.key)]));
  tell({ parts: you });
  assert.equal(text.getState(), "saved\ntyped since");
  assert.equal(quote.getState(), "saved quote");
  assert.equal(other.getState(), "other chat");
  assert.deepEqual(shown, [["c1", "a", "b"], ["c2"]], "the message box on screen is told about its files");
  assert.equal(listening(), 0);
  tell({});
  assert.equal(text.getState(), "saved\ntyped since", "once");
  app.kept.flushKept();
  assert.equal(start().continuity.draftStore("c1").getState(), "saved\ntyped since");

  // On several computers, one that isn't listed yet is unknown, never the owner's.
  state.unified = true;
  state.parts = { meta: {} };
  const many = start();
  assert.equal(many.continuity.draftStore("c2").getState(), "");
  tell({ unifiedHosts: [{ id: "desk", member: true }] });
  assert.equal(many.continuity.draftStore("c2").getState(), "");
  tell({ unifiedHosts: [{ id: "desk", member: true, memberId: "m1" }] });
  assert.equal(many.continuity.draftStore("c2").getState(), "other chat");
});

test("the app's window made again on Android returns to its chat once, over the start screen", () => {
  for (const [path, expected] of [["/chat/c1", "/chat/c1"], ["/main", "/main"], ["/chat/new", undefined], ["/settings", undefined]] as const) {
    rootLeft(path);
    assert.equal(takeLastPlace(), expected);
    assert.equal(takeLastPlace(), undefined);
  }
});
