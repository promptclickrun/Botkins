// The default text size is one step up (16 -> 17 on the phone, 1 -> 1.06 on the desktop), and a
// size the person picked always wins over it. The two map to each other without moving either.
import assert from "node:assert/strict";
import { test } from "node:test";
import { desktopTextSizeToMobile, hostAppearanceToMobilePrefs, mobileTextSizeToDesktop } from "../link-host/settings-sync.mjs";
import { TEXT_SIZE_BASE, TEXT_SIZE_DEFAULT } from "../src/ui/textSize";
import { phoneModule } from "./render-phone";

const { readPrefs } = phoneModule("../src/state/prefs", {
  "@/state/keep": { keep: async () => {}, readKept: async () => null },
}) as typeof import("../src/state/prefs");

test("a new phone reads at 17", () => {
  const prefs = readPrefs({});
  assert.equal(prefs.textSize, 17);
  assert.equal(prefs.textSizePicked, false);
  assert.equal(TEXT_SIZE_DEFAULT, 17);
  assert.equal(TEXT_SIZE_BASE, 16);
});

test("the old default saved for everyone moves up a step; any other saved size is kept", () => {
  assert.deepEqual([readPrefs({ textSize: 16 }).textSize, readPrefs({ textSize: 16 }).textSizePicked], [17, false]);
  for (const size of [13, 14, 15, 18, 19, 20]) {
    assert.deepEqual([readPrefs({ textSize: size }).textSize, readPrefs({ textSize: size }).textSizePicked], [size, true], `saved ${size}`);
  }
});

test("a size picked after the flag was kept stays, even 16", () => {
  assert.equal(readPrefs({ textSize: 16, textSizePicked: true }).textSize, 16);
  assert.equal(readPrefs({ textSize: 15, textSizePicked: true }).textSize, 15);
  assert.equal(readPrefs({ textSize: 15, textSizePicked: false }).textSize, 17);
  assert.equal(readPrefs({ textSize: 99, textSizePicked: true }).textSize, 20);
});

test("phone and computer defaults map to each other", () => {
  assert.equal(desktopTextSizeToMobile("default"), 17);
  assert.equal(mobileTextSizeToDesktop(17), "default");
  assert.equal(mobileTextSizeToDesktop(16), "default");
  assert.equal(mobileTextSizeToDesktop(15), "small");
  assert.equal(mobileTextSizeToDesktop(18), "large");
  for (const size of ["small", "default", "large", "larger"]) assert.equal(mobileTextSizeToDesktop(desktopTextSizeToMobile(size)), size);
  assert.equal(hostAppearanceToMobilePrefs({ textSize: "default" })?.textSizePicked, false);
  assert.equal(hostAppearanceToMobilePrefs({ textSize: "large" })?.textSizePicked, true);
});
