import test from "node:test";
import assert from "node:assert/strict";
import { createElement, createContext } from "react";
import { mount, phoneModule } from "./render-phone";

test("a named recommendation loads through the paired computer only when enabled and complete", async () => {
  const requests: string[] = [], opened: string[] = [];
  const settings = { linkPreviews: false };
  let showing = true;
  const fade = { duration: () => fade, withInitialValues: () => fade, reduceMotion: () => fade };
  const image = "data:image/png;base64,YWJj";
  const { AnswerText } = phoneModule("../src/features/chat/AnswerText.tsx", {
    "react-native": { View: "View", StyleSheet: { hairlineWidth: 1 } },
    "expo-image": { Image: "Image" },
    "react-native-reanimated": { FadeIn: fade, ReduceMotion: { System: "system" } },
    "./GifMedia": { MediaInView: createContext(true) },
    "@/ui/useMotion": { useMotion: () => false },
    "@/state/useAppActive": { useAppActive: () => true },
    "@/state/store": { onComputerChange: () => {}, useApp: (pick: Function) => pick({ parts: { settings } }) },
    "@/state/hooks": { useOnline: () => true },
    "@/state/link": { api: { linkPreview: async (url: string) => {
      requests.push(url);
      return { title: "Lunch", description: "Daily menu", image, url };
    } } },
    "@/ui": {
      useOnShow: () => showing, Tap: "Tap", T: "T", Markdown: "Markdown", radius: {}, space: {},
      useMessageLink: () => (url: string) => opened.push(url), useTheme: () => ({ colors: {} }),
    },
  });
  const url = "https://dinner.example/menu";
  const answer = "I recommend [lunch](" + url + ")";
  const show = (text: string, streaming = false) => mount(createElement(AnswerText, { text, streaming, plain: false }));
  await (await show(answer)).unmount();
  settings.linkPreviews = true;
  showing = false;
  await (await show(answer)).unmount();
  showing = true;
  await (await show(answer.slice(0, -2), true)).unmount();
  assert.deepEqual(requests, []);
  const { root, unmount } = await show(answer, true);
  assert.deepEqual(requests, [url]);
  assert.equal(root.root.findByType("Image").props.source, image);
  const tap = root.root.findByType("Tap");
  assert.equal(tap.props.accessibilityLabel, "Lunch, dinner.example");
  assert.deepEqual(opened, []);
  tap.props.onPress();
  assert.deepEqual(opened, [url]);
  await unmount();
  const complete = await show(answer);
  assert.equal(complete.root.root.findByType("Image").props.source, image);
  assert.deepEqual(requests, [url], "saving does not send another request over the relay");
  await complete.unmount();
  const saved = await show("### [Lunch](" + url + ")\n![Patio](" + url + "/patio.jpg)\n★ 4.2 · $$\nTry the soup.\n\n#### [Another](https://other.example)");
  assert.equal(saved.root.root.findAllByType("Image").length, 2);
  assert.equal(saved.root.root.findByType("Markdown").props.text, "Try the soup.");
  assert.deepEqual(requests.slice(1), [url + "/patio.jpg", "https://other.example/"]);
  await saved.unmount();
});
