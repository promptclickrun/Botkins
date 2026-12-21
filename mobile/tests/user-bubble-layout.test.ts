// Lay out the actual user message, attachments and Markdown with React Native's layout engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createContext, createElement as el, useContext } from "react";
import * as mediaLogic from "../src/features/artifacts/logic";
import { messageViews } from "./message-views";
import { mount, phoneModule } from "./render-phone";
import { findSpills, layoutBoxes } from "./yoga-layout";

const native = { View: "View", Text: "T", FlatList: "FlatList", ScrollView: "ScrollView", StyleSheet: { hairlineWidth: 1 } };
const icons = new Proxy({}, { get: (_, key) => String(key) });
const theme = {
  space: { xs: 4, sm: 8, md: 12 }, radius: { pill: 999, md: 12, lg: 16 },
  useTheme: () => ({ colors: { bubble: "bubble", onBubble: "ink" }, type: { callout: { fontSize: 16, lineHeight: 22 } } }),
};
const { Markdown } = phoneModule("../src/ui/Markdown", {
  "react-native": native, "lucide-react-native": icons, "expo-clipboard": {}, "@/state/chatPrefs": {},
  "./LinkHold": { LinkHold: createContext(null), MessageLink: createContext(null) },
  "./Tap": { Tap: "Tap" }, "./theme": theme, "./highlight": {}, "./haptics": {},
});
const { MessageHold } = phoneModule("../src/ui/LinkHold", {
  "react-native": { View: "Hold" }, "react-native-gesture-handler": {}, "expo-web-browser": {}, "expo-clipboard": {}, "expo-router": {},
  "@/features/spaces/logic": {}, "@/state/store": {}, "./haptics": {}, "./Tap": { InHoldMenu: createContext(false) },
  "./touchTargets": { TouchTargets: createContext({}) },
});
const selecting = createContext(false);
const ui = { ...theme, Markdown, T: "T", Tap: "Tap", SelectableText: "Selected", MessageHold, useMessageLink: () => null };
const bits = phoneModule("../src/features/artifacts/ArtifactBits", {
  "react-native": native, "expo-image": { Image: "Image" }, "lucide-react-native": icons,
  "@/ui": ui, "@/state/files": {}, "@/state/hooks": {}, "./NativeVideo": {},
  "./data": { useInlinePicture: () => ({ uri: "local" }), useDownload: () => null, useThumbnail: () => "poster" },
  "../chat/GifMedia": { useGifMotion: () => ({ visible: true, play: false }) },
});
const { UserBubble } = messageViews({
  "react-native": native, "lucide-react-native": icons, "expo-router": {}, "react-native-reanimated": {},
  "@/state/hooks": {}, "@/state/unified": {}, "@/state/link": {}, "@/state/store": {}, "@/features/bots/AlertActions": {}, "./A2uiSurface": {},
  "@/ui": ui, "./MessageDates": { MessageTimestamp: createContext(() => "7:46 PM") },
  "./selecting": { useSelecting: () => useContext(selecting) },
  "./feedLook": { useFeedLook: () => ({ markdown: true, highlight: false, wrapCode: true }) },
  "./compose": { splitBoardQuote: (text: string) => ({ rest: text }) },
  "@/features/artifacts/logic": mediaLogic, "@/features/artifacts/ArtifactBits": bits,
  "@/features/market/recipeIntent": { isRecipeFile: () => false },
  "@/features/artifacts/data": { useMessageAttachments: (chat: string, files: { path: string }[]) =>
    chat ? Object.fromEntries(files.map(file => [file.path, file])) : {} },
});

const list = "Two things:\n1. The slider notches are misaligned with the settings on the folded screen.\n2. I don't see a way to manage existing sections in the Threads menu.";
function row(text: string, names: string[], chatId = "chat", side = "right") {
  const attachments = names.map(name => ({ name, path: "/" + name, id: name }));
  return el("View", null, el(UserBubble, {
    message: { role: "user", text, time: 1, attachments }, id: "msg", index: 0, media: [], timestamps: true, chatId, side,
  }), el("T", null, "Next reply"));
}

for (const names of [["photo.png"], ["spec.pdf"], ["one.png", "two.jpg"], []]) {
  test("a numbered user message reserves room for both items before the next reply with " + (names.join(", ") || "no attachments"), async t => {
    const screen = await mount(row(list, names, ""));
    t.after(screen.unmount);
    for (const chat of ["", "chat"]) {
      await act(async () => screen.root.update(row(list, names, chat)));
      for (const width of [320, 640, 366, 260, 320]) {
        const boxes = await layoutBoxes(screen.root.toJSON()!, width, 4000);
        const hold = boxes.find(b => b.label.endsWith(":Hold"))!;
        const item = boxes.find(b => b.label.includes("manage existing"))!;
        const stamp = boxes.find(b => b.label.includes("7:46 PM"))!;
        const reply = boxes.find(b => b.label.includes("Next reply"))!;
        assert.ok(Math.abs(hold.width - width * 0.84) < 1, "bubble width " + hold.width + " in " + width);
        assert.ok(item.width >= hold.width - 61, "text uses the remaining width after padding and list marker");
        assert.ok(item.y + item.height <= hold.y + hold.height);
        assert.ok(hold.y + hold.height - item.y - item.height < 12, "row ends at the last line and bottom padding");
        assert.ok(hold.y + hold.height <= stamp.y && stamp.y + stamp.height <= reply.y);
      }
    }
  });
}

test("a short text-only bubble still hugs the text", async t => {
  const screen = await mount(row("OK", []));
  t.after(screen.unmount);
  const boxes = await layoutBoxes(screen.root.toJSON()!, 320, 400);
  const hold = boxes.find(b => b.label.endsWith(":Hold"))!;
  assert.ok(hold.width < 70 && Math.abs(hold.x + hold.width - 320) < 1);
});

for (const names of [["tall.png"], ["a.png", "b.jpg"], ["demo.mp4"], ["very-long-name-".repeat(6) + ".pdf"]]) {
  test("resizing keeps the preview within its column and separate from the caption for " + names[0].slice(-12), async t => {
    const screen = await mount(row("Check this", names));
    t.after(screen.unmount);
    for (const width of [320, 700, 220, 320]) {
      const available = width * 0.84;
      const inspect = async (phase: string) => {
        const tree = screen.root.toJSON()!;
        const boxes = await layoutBoxes(tree, width, 4000);
        const hold = boxes.find(b => b.label.endsWith(":Hold"))!;
        assert.ok(Math.abs(hold.width - available) < 1, "the file never sets caption width");
        assert.deepEqual(await findSpills(tree, width), [], phase + " layout at " + width);
        const preview = boxes.find(b => b.label.endsWith(":Image"));
        if (preview) {
          assert.ok(preview.height > 0 && preview.height <= 481);
          assert.ok(preview.y + preview.height < hold.y);
          if (phase === "after" && names[0] === "tall.png") {
            assert.ok(Math.abs(preview.width / preview.height - 360 / 960) < 0.01);
          }
        }
      };
      await inspect("before");
      await act(async () => {
        for (const view of screen.root.root.findAllByType("View" as never)) {
          view.props.onLayout?.({ nativeEvent: { layout: { width: available } } });
        }
        for (const image of screen.root.root.findAllByType("Image" as never)) {
          image.props.onLoad?.({ source: { width: 360, height: 960 } });
        }
      });
      await inspect("after");
    }
  });
}

test("expanding an attachment caption in a group chat preserves the badge space and moves the reply down", async t => {
  const text = Array.from({ length: 22 }, (_, i) => (i + 1) + ". Check a different setting.").join("\n");
  const render = (selected: boolean) => el(selecting.Provider, { value: selected }, row(text, ["photo.png"], "chat", "left"));
  const screen = await mount(render(false));
  t.after(screen.unmount);
  async function layout(needle: string) {
    const boxes = await layoutBoxes(screen.root.toJSON()!, 320, 4000);
    const caption = boxes.find(b => b.label.endsWith(needle))!;
    const reply = boxes.find(b => b.label.includes("Next reply"))!;
    const padding = needle === ":Selected" ? 15 : 0;
    assert.ok(Math.abs(caption.x - 34 - padding) < 1, "26-point badge and 8-point gap");
    assert.ok(Math.abs(caption.x + caption.width + padding - 320 * 0.88) < 1);
    assert.ok(caption.y + caption.height < reply.y);
    return reply.y;
  }
  const collapsed = await layout(":Hold");
  const expand = screen.root.root.find(node => node.props.accessibilityState?.expanded === false);
  await act(async () => expand.props.onPress());
  assert.ok(await layout(":Hold") > collapsed);
  await act(async () => screen.root.update(render(true)));
  await layout(":Selected");
});
