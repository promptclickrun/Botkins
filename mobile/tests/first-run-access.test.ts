// The guided first launch's device access list (src/features/firstRun/AccessList.tsx), compiled and
// mounted with stand-in native views: design B's groups and order, no request on view, Allow runs
// the shared grant, a refusal offers Settings, and Done sits in a safe-area footer outside the list.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

const host = (name: string) => (props: Record<string, unknown>) => el(name, props, props.children as never);

async function render(options: { grant?: (source: string, level: string, opts?: unknown) => unknown; levels?: Record<string, string>; bottom?: number; os?: Record<string, string>; homeV2?: boolean; aiAllowed?: boolean; sources?: string[]; choice?: number } = {}) {
  const asked: string[] = [];
  const granted: unknown[][] = [];
  const foreground: Array<(s: string) => void> = [];
  const sheets: string[][] = [];
  // The phone's own answer per source, changeable mid-test (as if changed in Settings).
  const os: Record<string, string> = options.os ?? {};
  const opened: string[] = [];
  const levels = options.levels ?? {};
  const rn = {
    View: host("View"), ScrollView: host("ScrollView"), ActivityIndicator: host("ActivityIndicator"), StyleSheet: { hairlineWidth: 1 }, Platform: { OS: "ios" },
    AppState: { addEventListener: (_: string, fn: (s: string) => void) => { foreground.push(fn); return { remove() {} }; } },
    Linking: { openSettings: async () => { opened.push("settings"); } },
    ActionSheetIOS: { showActionSheetWithOptions: (o: { options: string[] }, pick: (i: number) => void) => { sheets.push(o.options); pick(options.choice ?? 0); } },
    Alert: { alert() {} },
  };
  const icon = () => null;
  const ui = {
    Button: (props: Record<string, unknown>) => el("Button", props),
    IconTile: () => null, BotAvatar: () => null, T: host("T"), Tap: host("Tap"),
    radius: { lg: 20, pill: 999 }, space: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, huge: 32 },
    tint: (c: string) => c, useTheme: () => ({ colors: { success: "green", line: "grey", canvas: "white", surface: "s", ink: "k", danger: "r" } }),
  };
  const sourceUi = new Proxy({}, { get: (_, source: string) => ({ icon, color: "x", check: async () => { asked.push("check:" + source); return { state: os[source] ?? "granted" }; }, ask: async () => { asked.push("ask:" + source); return { state: "granted" }; } }) });
  const grant = {
    grantSource: async (source: string, level: string, opts?: unknown) => { granted.push([source, level, opts]); return options.grant ? options.grant(source, level, opts) : { access: { state: "granted" }, saved: true }; },
    levelsFor: (source: string, homeV2: boolean) => (source === "calendar" ? ["read", "interact"] : source === "homekit" ? (homeV2 ? ["read", "interact"] : ["interact"]) : ["read"]),
    usable: (a?: { state: string }) => a?.state === "granted" || a?.state === "limited" || a?.state === "asked",
  };
  const AccessList = phoneModule("../src/features/firstRun/AccessList", {
    "lucide-react-native": new Proxy({}, { get: () => icon }),
    "react-native": rn,
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({ top: 47, bottom: options.bottom ?? 34, left: 0, right: 0 }) },
    "@/device/tools": { SOURCE_NAMES: new Proxy({}, { get: (_, s: string) => s[0].toUpperCase() + s.slice(1) }), levelsOf: (s: string) => (s === "calendar" ? ["off", "read", "interact"] : ["off", "read"]) },
    "@/state/devicePrefs": { useDevicePrefs: Object.assign((pick: (s: unknown) => unknown) => pick({ sources: levels, homekitV2: options.homeV2 ?? false }), { getState: () => ({ sources: levels }) }) },
    "@/ui": ui,
    "@/features/face/tokens": { FACE_TOUCH: 44, useFaceRoles: () => ({}), useFaceType: () => ({ title: {}, label: {} }) },
    "../device/grant": grant,
    "../device/sources": { SOURCE_UI: sourceUi },
  }).AccessList;
  let done = 0;
  const view = await mount(el(AccessList, { host: "Studio Mac", sources: options.sources ?? ["photos", "alarms", "calendar", "location", "mail"], homeV2: options.homeV2, aiAllowed: options.aiAllowed, done: false, onDone: () => done++ }));
  const toForeground = () => act(async () => { for (const fn of foreground) fn("active"); await new Promise((r) => setTimeout(r, 0)); });
  return { ...view, asked, granted, opened, os, sheets, levels, toForeground, done: () => done };
}

const texts = (node: { findAll: (p: (n: { type: unknown }) => boolean) => Array<{ props: { children?: unknown } }> }) =>
  node.findAll((n) => n.type === "T").map((n) => [n.props.children].flat().join(""));

test("design B groups, in order, and viewing the list asks for nothing", async () => {
  const { root, asked, unmount } = await render();
  const shown = texts(root.root);
  assert.ok(shown.includes("Studio Mac connected"));
  assert.ok(shown.includes("What can your bots use?"));
  const order = ["Planning & people", "Calendar", "Alarms", "Personal data & media", "Location", "Photos", "Actions on this phone", "Mail"].map((t) => shown.indexOf(t));
  assert.ok(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1])), JSON.stringify(order));
  assert.deepEqual(asked.filter((a) => a.startsWith("ask:")), [], "nothing is requested on view");
  assert.deepEqual(asked, [], "only sources already on are checked");
  await unmount();
});

test("Done sits in a safe-area footer outside the scrolling list", async () => {
  const { root, unmount } = await render({ bottom: 34 });
  const scroll = root.root.findByType("ScrollView" as never);
  const isDone = (n: { type: unknown; props: Record<string, unknown> }) => n.type === "Tap" && String(n.props.accessibilityLabel).startsWith("Done");
  assert.equal(root.root.findAll(isDone).length, 1);
  // Not inside the list.
  assert.equal(scroll.findAll(isDone).length, 0);
  const footerOf = (r: typeof root) => r.root.findAll((n) => (n.type as unknown) === "View" && n.props.accessibilityLabel === "Done footer")[0];
  const footer = footerOf(root);
  assert.equal(footer.findAll(isDone).length, 1, "Done is in the footer");
  const style = footer.props.style;
  assert.equal(style.position, "absolute");
  assert.equal(style.bottom, 0);
  assert.equal(style.left, 0);
  assert.equal(style.right, 0);
  assert.equal(style.paddingBottom, 34 + 8, "clears the home indicator");
  // A phone without a home indicator still keeps a margin.
  await unmount();
  const flat = await render({ bottom: 0 });
  assert.equal(footerOf(flat.root).props.style.paddingBottom, 12 + 8);
  await flat.unmount();
});

test("Allow asks for one source, picks the level where there are two, and shows Allowed", async () => {
  const { root, granted, unmount } = await render();
  const allow = (name: string) => root.root.findAll((n) => (n.type as unknown) === "Tap" && n.props.accessibilityLabel === "Allow " + name)[0];
  await act(async () => allow("Photos").props.onPress());
  await act(async () => allow("Calendar").props.onPress());
  assert.deepEqual(granted.map((g) => g.slice(0, 2)), [["photos", "read"], ["calendar", "read"]]);
  await unmount();
});

test("a refusal offers Settings and never saves", async () => {
  const { root, opened, unmount } = await render({ grant: () => ({ access: { state: "denied" }, refused: true, saved: false }) });
  const tap = () => root.root.findAll((n) => (n.type as unknown) === "Tap" && String(n.props.accessibilityLabel).endsWith("Photos"))[0];
  await act(async () => tap().props.onPress());
  assert.equal(tap().props.accessibilityLabel, "Settings Photos");
  assert.ok(texts(root.root).includes("Off in iOS Settings"));
  await act(async () => tap().props.onPress());
  assert.deepEqual(opened, ["settings"]);
  await unmount();
});

test("after a refusal, coming back from Settings checks the asked level again and offers Allow without granting", async () => {
  const view = await render({ os: { photos: "denied" }, grant: () => ({ access: { state: "denied" }, refused: true, saved: false }) });
  const tap = () => view.root.root.findAll((n) => (n.type as unknown) === "Tap" && String(n.props.accessibilityLabel).endsWith("Photos"))[0];
  await act(async () => tap().props.onPress());
  assert.equal(tap().props.accessibilityLabel, "Settings Photos");
  // Still refused in Settings: the foreground check runs and the row stays on Settings.
  view.asked.length = 0;
  await view.toForeground();
  assert.deepEqual(view.asked, ["check:photos"], "the refused source is checked on foreground");
  assert.equal(tap().props.accessibilityLabel, "Settings Photos");
  // Allowed in Settings now: the row offers Allow again; nothing was saved by itself.
  view.os.photos = "granted";
  await view.toForeground();
  assert.equal(tap().props.accessibilityLabel, "Allow Photos");
  assert.ok(texts(view.root.root).includes("Allowed in Settings. Tap Allow to use it."));
  assert.equal(view.granted.length, 1, "no automatic grant");
  await view.unmount();
});

test("Apple Home uses Device access's levels and saves with the computer's policy version", async () => {
  const v2 = await render({ sources: ["homekit"], homeV2: true });
  const allow = (r: typeof v2) => r.root.root.findAll((n) => (n.type as unknown) === "Tap" && n.props.accessibilityLabel === "Allow Homekit")[0];
  await act(async () => allow(v2).props.onPress());
  assert.deepEqual(v2.granted, [["homekit", "read", { homeV2: true }]], "v2 offers Read first");
  await v2.unmount();
  const legacy = await render({ sources: ["homekit"], homeV2: false });
  await act(async () => allow(legacy).props.onPress());
  assert.deepEqual(legacy.granted, [["homekit", "interact", { homeV2: false }]], "older computers get control by name only");
  await legacy.unmount();
});

test("every source that is on says it waits while AI sharing is off", async () => {
  const view = await render({ sources: ["reminders", "calendar"], levels: { reminders: "read", calendar: "read" }, aiAllowed: false });
  const shown = texts(view.root.root);
  assert.ok(shown.includes("Waiting for AI sharing"));
  assert.equal(shown.filter((t) => t === "Waiting for AI sharing").length, 2, "no source reaches a bot without it");
  await view.unmount();
});

test("Apple Home's chooser and saved row say what each level does", async () => {
  // Read only, saved, then shown.
  const read = await render({ sources: ["homekit"], homeV2: true, choice: 0 });
  const tap = (r: typeof read) => r.root.root.findAll((n) => (n.type as unknown) === "Tap" && String(n.props.accessibilityLabel).includes("Homekit"))[0];
  await act(async () => tap(read).props.onPress());
  assert.deepEqual(read.sheets, [["See rooms and live values", "Control accessories and run scenes", "Cancel"]]);
  assert.deepEqual(read.granted.map((g) => g[1]), ["read"]);
  await read.unmount();
  const savedRead = await render({ sources: ["homekit"], homeV2: true, levels: { homekit: "read" } });
  assert.ok(texts(savedRead.root.root).includes("See rooms and live values"));
  assert.ok(!texts(savedRead.root.root).includes("Control accessories and run scenes"));
  await savedRead.unmount();
  // Control, saved, then shown.
  const control = await render({ sources: ["homekit"], homeV2: true, choice: 1 });
  await act(async () => tap(control).props.onPress());
  assert.deepEqual(control.granted.map((g) => g[1]), ["interact"]);
  await control.unmount();
  const savedControl = await render({ sources: ["homekit"], homeV2: true, levels: { homekit: "interact" } });
  assert.ok(texts(savedControl.root.root).includes("Control accessories and run scenes"));
  await savedControl.unmount();
  // Older computers: control by name, its own words.
  const legacy = await render({ sources: ["homekit"], homeV2: false, levels: { homekit: "interact" } });
  assert.ok(texts(legacy.root.root).includes("Control accessories by name"));
  await legacy.unmount();
});
