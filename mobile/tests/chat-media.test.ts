import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el, type Ref, useImperativeHandle } from "react";
import { gifById, gifPage } from "../src/features/chat/giphy";
import { inlineOriginal } from "../src/features/artifacts/logic";
import { mount, phoneModule } from "./render-phone";

const item = { id: "abc", images: { fixed_height: { width: "200", height: "100", url: "https://media.giphy.com/media/abc/giphy.gif" } } };

test("trending and search page by server entries, including unsupported renditions", async t => {
  const signal = new AbortController().signal;
  const urls: URL[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(new URL(url));
    assert.equal(init.signal, signal);
    assert.equal(init.cache, "no-store");
    return Response.json({ data: [item, { id: "missing" }], pagination: { total_count: 4 } });
  });
  const trending = await gifPage("test", "", 0, signal);
  assert.equal(urls[0].pathname, "/v1/gifs/trending");
  assert.deepEqual(trending.items.map(entry => entry.id), ["abc"]);
  assert.equal(trending.next, 2);
  const search = await gifPage("test", "dogs & cats", 2, signal);
  assert.equal(urls[1].pathname, "/v1/gifs/search");
  assert.equal(urls[1].searchParams.get("q"), "dogs & cats");
  assert.equal(urls[1].searchParams.get("offset"), "2");
  assert.equal(search.next, null);
});

test("lookup rejects mismatched IDs and rate limits are not empty results", async t => {
  const signal = new AbortController().signal;
  t.mock.method(globalThis, "fetch", async (url: string) => url.includes("trending") ? new Response(null, { status: 429 }) : Response.json({ data: item }));
  await assert.rejects(gifById("test", "other", signal), /unavailable/);
  await assert.rejects(gifPage("test", "", 0, signal), /Try again later/);
});

test("GIF originals bypass the still thumbnail thresholds but not large download consent", () => {
  const mb = 1024 * 1024;
  assert.equal(inlineOriginal(25 * mb, true, true), true);
  assert.equal(inlineOriginal(25 * mb + 1, false, true), false);
  assert.equal(inlineOriginal(4 * mb, true, false), false);
  assert.equal(inlineOriginal(8 * mb, false, false), true);
});

test("a visible GIF uses a direct ID lookup, stops offscreen and respects Reduce Motion", async t => {
  const previous = process.env.EXPO_PUBLIC_GIPHY_IOS_KEY;
  process.env.EXPO_PUBLIC_GIPHY_IOS_KEY = "test";
  t.after(() => { if (previous === undefined) delete process.env.EXPO_PUBLIC_GIPHY_IOS_KEY; else process.env.EXPO_PUBLIC_GIPHY_IOS_KEY = previous; });
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({ data: item }));
  let reduced = false;
  const { GifPreview, MediaInView } = phoneModule("../src/features/chat/GifMedia", {
    "lucide-react-native": { Play: "Play", Pause: "Pause" },
    "expo-image": { Image: "Image" }, "react-native": { Platform: { OS: "ios" }, View: "View", Pressable: "Pressable" },
    "react-native-safe-area-context": {}, "@/state/store": {}, "@/state/useAppActive": { useAppActive: (active: boolean) => active },
    "@/ui": { T: "T", radius: { md: 12 }, useOnShow: () => true, useTheme: () => ({ colors: {} }) },
    "@/ui/liquid-glass/useReducedMotion": { useReducedMotion: () => reduced },
  });
  const row = (value: boolean) => el(MediaInView.Provider, { value }, el(GifPreview, { id: "abc" }));
  const screen = await mount(row(false));
  t.after(screen.unmount);
  assert.equal(fetch.mock.calls.length, 0);
  await act(async () => screen.root.update(row(true)));
  assert.equal(new URL(String(fetch.mock.calls[0].arguments[0])).pathname, "/v1/gifs/abc");
  const image = () => screen.root.root.findByType("Image" as never).props;
  assert.equal(image().autoplay, true);
  assert.equal(image().cachePolicy, "none");
  await act(async () => screen.root.update(row(false)));
  assert.equal(screen.root.root.findAllByType("Image" as never).length, 0);
  reduced = true;
  await act(async () => screen.root.update(row(true)));
  assert.equal(image().autoplay, false);
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Play GIF" }).props.onPress());
  assert.equal(image().autoplay, true);
  await act(async () => screen.root.root.findByProps({ accessibilityLabel: "Pause GIF" }).props.onPress());
  assert.equal(image().autoplay, false);
});

test("the sketch waits for ink, confirms destructive actions and adds only the exported PNG", async t => {
  const added: string[] = [];
  const prompts: string[] = [];
  let cleared = 0, closed = 0;
  const canvas = { save: async () => "file:///sketch.png", clear: async () => { cleared++; } };
  function Sketch({ ref, ...props }: { ref: Ref<typeof canvas> }) {
    useImperativeHandle(ref, () => canvas, []);
    return el("Canvas", props);
  }
  const { SketchSheet } = phoneModule("../src/features/chat/SketchSheet", {
    expo: { requireNativeView: () => Sketch, requireOptionalNativeModule: () => ({}) },
    "react-native": { Platform: { OS: "ios" }, View: "View", Pressable: "Pressable", Modal: "Modal", Alert: { alert: (title: string) => prompts.push(title) } },
    "react-native-safe-area-context": { useSafeAreaInsets: () => ({}) }, "./native": {},
    "@/ui": { T: "T", space: {}, radius: {}, useTheme: () => ({ colors: {} }) },
  });
  const screen = await mount(el(SketchSheet, { close: () => closed++, onAdd: (uri: string) => added.push(uri) }));
  t.after(screen.unmount);
  const button = (label: string) => screen.root.root.findByProps({ children: label }).parent!.props;
  assert.equal(button("Add").disabled, true);
  await act(async () => screen.root.root.findByType("Canvas" as never).props.onDrawingChange({ nativeEvent: { hasInk: true } }));
  await act(async () => { button("Clear").onPress(); button("Cancel").onPress(); });
  assert.deepEqual(prompts, ["Clear this sketch?", "Discard this sketch?"]);
  assert.equal(cleared + closed, 0);
  assert.deepEqual(added, []);
  await act(async () => button("Add").onPress());
  assert.deepEqual(added, ["file:///sketch.png"]);
});
