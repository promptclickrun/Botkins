// The menus' gestures and actions (firmware/core/src/nav.cpp, checked by firmware/host/nav_test.cpp):
// a hold on Home talks and a swipe past Muse's 12 px slop never does, Home and Settings side by side,
// pages pushed and popped, momentum scrolling in bounds, taps cancelled by a scroll, sliders that
// never swipe back, Sound, Display, Wi-Fi and Power's cards, the yellow key and the 30 s idle return.
//
//   sh firmware/build-host.sh && node --test tests/*.test.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const NAV = process.env.BOTKINS_GADGET_NAV ?? join(here, "../firmware/build/botkins-gadget-nav");

test("the menus: hold vs swipe, slides, scrolling, sliders and each card's action", () => {
  let output;
  try {
    output = execFileSync(NAV, [], { encoding: "utf8" });
  } catch (error) {
    assert.fail(`${error.stdout ?? ""}${error.message}`);
  }
  assert.match(output, /nav checks ok/);
});
