// The phone's side of Animate replies: the pacing hook, the finished message that carries on from it, and
// what each native view is told about its new letters. The pace itself is tested on the desktop
// (desktop/test/reply-pace.test.mjs).
import assert from "node:assert/strict";
import { afterEach, mock, test } from "node:test";
import { act, createContext, createElement as el } from "react";
import { create } from "zustand";
import { replyArrivals } from "../../desktop/src/shared/replyPace";
import { mount, phoneModule } from "./render-phone";

const MediaInView = createContext(true);
const usePhone = create(() => ({ animateReplies: true, reduced: false, active: true, shown: true, covered: false }));
const start = { ...usePhone.getState() };
const reveal = phoneModule("../src/features/chat/replyReveal", {
  "@/state/chatPrefs": { useChatPrefs: (select: (prefs: { animateReplies: boolean }) => unknown) => usePhone(select) },
  "@/state/useAppActive": { useAppActive: (on = true) => usePhone((s) => s.active) && on },
  "@/ui/reducedMotion": { useReducedMotion: () => usePhone((s) => s.reduced) },
  "@/ui/cover": { useModalCovered: (on = true) => usePhone((s) => s.covered) && on },
  "@/ui/useOnShow": { useOnShow: (on = true) => usePhone((s) => s.shown) && on },
  "./GifMedia": { MediaInView },
  "../../../../desktop/src/shared/replyPace": require("../../desktop/src/shared/replyPace"),
});
const prose = (length: number) => "The quick brown fox jumps over the lazy dog near the river bank. ".repeat(Math.ceil(length / 65)).slice(0, length);

type Seen = { text: string; ink?: boolean; release?: { from: number; to: number } };
let live: Seen;
let landed: Seen | undefined;
let draws = 0;
function Live({ text }: { text: string }) {
  live = reveal.usePacedReply("c", text);
  draws++;
  return null;
}
function Landed({ id, run, text }: { id: string; run?: string; text: string }) {
  landed = { text, ...reveal.useLandedReply("c", id, run, text) };
  return null;
}
function Chat({ run, text, done, inView = true }: { run?: string; text?: string; done?: { id: string; run?: string; text: string }; inView?: boolean }) {
  reveal.useReplyArrivals("c", run);
  return el(MediaInView.Provider, { value: inView }, text !== undefined && el(Live, { text }), done && el(Landed, { key: done.id, ...done }));
}
const tick = (ms: number) => act(async () => mock.timers.tick(ms));

/** A chat that has been open for a while, then a turn starts. */
async function open() {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  landed = undefined;
  const screen = await mount(el(Chat, {}));
  await tick(2000);
  const show = (props: Parameters<typeof Chat>[0]) => act(async () => screen.root.update(el(Chat, props)));
  await show({ run: "r" });
  return { ...screen, show };
}
afterEach(() => {
  mock.timers.reset();
  usePhone.setState(start);
});

test("a long batch is spread, ends exact, and stops drawing", async () => {
  const { show, unmount } = await open();
  await show({ run: "r", text: prose(600) });
  assert.ok(live.text.length > 0 && live.text.length < 600);
  assert.equal(live.release!.from, 0);
  await tick(300);
  assert.equal(live.text, prose(600));
  draws = 0;
  await tick(5000);
  assert.equal(draws, 0);
  await unmount();
});

test("the saved reply goes on from the last word that was seen, and a row that comes back later is still", async () => {
  const { show, unmount } = await open();
  await show({ run: "r", text: prose(300) });
  await tick(300);
  await show({ run: "r", done: { id: "m1", run: "r", text: prose(400) } });
  assert.deepEqual([landed!.release!.from, landed!.release!.to], [prose(300).trimEnd().length, 400]);
  await show({});
  await tick(3000);
  await show({ done: { id: "m1", run: "r", text: prose(400) } });
  assert.equal(landed!.release, undefined);
  assert.equal(landed!.ink, undefined, "history has no native view around its text");
  await unmount();
});

test("a stop or an error mid-batch shows the words that were saved, all of them", async () => {
  const { show, unmount } = await open();
  await show({ run: "r", text: prose(600) });
  const seen = live.text.trimEnd().length;
  await show({ done: { id: "m1", run: "r", text: prose(600) } });
  assert.equal(landed!.text, prose(600));
  assert.equal(landed!.release!.from, seen, "only what was still waiting is new");
  await unmount();
});

for (const [name, off] of [["the setting is off", { animateReplies: false }], ["Reduce Motion is on", { reduced: true }], ["a sheet covers the chat", { shown: false }], ["a modal covers it", { covered: true }], ["the app is in the background", { active: false }]] as const) {
  test("text shows as it arrives, without a clock, when " + name, async () => {
    const { show, unmount } = await open();
    await show({ run: "r", text: prose(300) });
    await act(async () => usePhone.setState(off));
    assert.equal(live.text, prose(300), "the rest shows at once");
    await show({ run: "r", text: prose(900) });
    assert.equal(live.text, prose(900));
    assert.equal(live.ink, "animateReplies" in off ? undefined : false);
    draws = 0;
    await tick(1000);
    assert.equal(draws, 0);
    if (!("animateReplies" in off)) {
      await act(async () => usePhone.setState(start));
      assert.equal(live.text, prose(900), "coming back mid-reply replays nothing");
      assert.equal(live.release, undefined);
    }
    await unmount();
  });
}

test("a live row scrolled out of view rests, and another chat starts with nothing seen", async () => {
  const { show, unmount } = await open();
  await show({ run: "r", text: prose(600) });
  await show({ run: "r", text: prose(900), inView: false });
  assert.deepEqual([live.text, live.ink], [prose(900), false]);
  await unmount();
  assert.equal(replyArrivals.landed("c", "m9", "r", prose(900)), undefined);
});

test("each native view hears how much of its text was seen, and code and tables have none", async () => {
  const native = { Text: "Text", View: "View", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 0.5 }, Platform: { OS: "ios" } };
  const colors = new Proxy({}, { get: (_target, key) => String(key) });
  const type = { callout: { fontSize: 16, lineHeight: 22 }, subhead: {}, footnote: { fontSize: 13, lineHeight: 18 }, caption: {}, mono: {}, headline: {}, title3: {}, label: {} };
  const { Markdown } = phoneModule("../src/ui/Markdown", {
    "expo-clipboard": {}, "lucide-react-native": new Proxy({}, { get: (_target, key) => String(key) }), "react-native": native, "./Reveal": { Reveal: "Reveal" },
    "@/state/chatPrefs": { useChatPrefs: () => false }, "./haptics": { haptic: {} }, "./Tap": { Tap: "Tap" },
    "./theme": { useTheme: () => ({ colors, type }), radius: { md: 14 }, space: { xs: 4, sm: 8, md: 12 } },
    "./LinkHold": { LinkHold: createContext(null), MessageLink: createContext(() => {}), openLink() {}, linkPress: () => ({}) },
  });
  const draw = (text: string, from: number | undefined, at = 1000) =>
    el(Markdown, { text, streaming: true, ink: true, highlight: false, wrapCode: false, release: from === undefined ? undefined : { from, to: text.length, pace: 2, at } });
  const first = "All **settled** here.\n\nNow the ";
  const screen = await mount(draw(first, first.indexOf("Now")));
  const told = () => screen.root.root.findAll((node) => (node.type as unknown) === "Reveal").map(({ props }) => [props.seen, props.at]);
  assert.deepEqual(told(), [[17, 0], [0, 1000]], "the first paragraph is at rest");
  const second = first + "- list";
  await act(async () => screen.root.update(draw(second, first.length, 1100)));
  assert.deepEqual(told()[1], [8, 1100]);
  const code = "One.\n\n```js\nlet a = 1;\n```\n\n| A | B |\n| - | - |\n| c | d |\n\n- first\n- second item";
  const more = await mount(draw(code, code.indexOf("- first")));
  const views = more.root.root.findAll((node) => (node.type as unknown) === "Reveal").map(({ props }) => [props.seen, props.at]);
  assert.deepEqual(views, [[4, 0], [0, 1000], [0, 1010]], "one for each text outside the code and the table, in reading order");
  const landing = await mount(el(Markdown, { text: "- first\n- second item", ink: true, highlight: false, wrapCode: false, release: { from: 16, to: 21, pace: 2, at: 1000 } }));
  assert.deepEqual(landing.root.root.findAll((node) => (node.type as unknown) === "Reveal").map(({ props }) => [props.seen, props.at]), [[5, 0 + 1000], [6, 1000]]);
  for (const tree of [screen, more, landing]) await tree.unmount();
});
