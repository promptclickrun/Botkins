// A bot's name as a title stays on one line and shrinks to fit: the phone never breaks inside it.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

test("fitted text is one shrinking line with an ellipsis, at any text size", async (t) => {
  const { T } = phoneModule("../src/ui/Text", {
    "react-native": { Text: "Text", StyleSheet: { flatten: (styles: unknown[]) => Object.assign({}, ...styles.flat(3).filter(Boolean)) } },
    "./fonts": { NO_MEDIUM: new Set() },
    "./theme": { BODY_FONT: "body", DISPLAY_FONT: "display", useTheme: () => ({ colors: {}, type: { body: {}, headline: {} } }) },
  });
  const drawn = async (props: object) => {
    const screen = await mount(el(T, props, "Gordiehausen"));
    t.after(screen.unmount);
    const { numberOfLines, adjustsFontSizeToFit, minimumFontScale, maxFontSizeMultiplier, children } = screen.root.root.findByType("Text" as never).props;
    return { numberOfLines, adjustsFontSizeToFit, minimumFontScale, maxFontSizeMultiplier, children };
  };
  const whole = { maxFontSizeMultiplier: 1.35, children: "Gordiehausen" };
  assert.deepEqual(await drawn({ fit: true }), { numberOfLines: 1, adjustsFontSizeToFit: true, minimumFontScale: 0.6, ...whole });
  assert.deepEqual(await drawn({ fit: true, minimumFontScale: 0.75 }), { numberOfLines: 1, adjustsFontSizeToFit: true, minimumFontScale: 0.75, ...whole });
  assert.deepEqual(await drawn({}), { numberOfLines: undefined, adjustsFontSizeToFit: undefined, minimumFontScale: undefined, ...whole });
});
