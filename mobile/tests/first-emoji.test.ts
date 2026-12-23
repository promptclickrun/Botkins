// The reaction keyboard's one emoji: the phone's native reading, the reading Android uses, and what the computer accepts.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setReaction } from "../../desktop/desktop/link/message-reactions.mjs";
import { firstEmoji } from "../src/features/chat/messageMenu";

const WHOLE = ["❤️", "👍🏽", "☝🏽", "✌️", "🇺🇸", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "1️⃣", "#️⃣", "👨‍👩‍👧‍👦", "🏳️‍🌈"];

test("one whole emoji is taken, which the computer accepts, without Intl.Segmenter", (t) => {
  // Hermes, the phone's engine, has no Segmenter.
  const segmenter = Object.getOwnPropertyDescriptor(Intl, "Segmenter")!;
  Object.defineProperty(Intl, "Segmenter", { value: undefined, configurable: true });
  t.after(() => Object.defineProperty(Intl, "Segmenter", segmenter));
  for (const emoji of WHOLE) {
    assert.equal(firstEmoji(emoji + "🎂"), emoji, emoji);
    assert.equal(setReaction({}, emoji, "owner"), "changed", emoji);
  }
  assert.equal(firstEmoji("hi 🎉"), "🎉");
  // Letters, digits and a sticker (an object character) do nothing.
  for (const text of ["", "a", "hello", "1", "#", "?!", "\uFFFC", "🇺"]) assert.equal(firstEmoji(text), null, JSON.stringify(text));
});

const swiftReady = process.platform === "darwin" && (() => {
  try { execFileSync("swiftc", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

test("FirstEmoji.swift takes the same ones", { skip: !swiftReady && "needs swiftc on a Mac" }, () => {
  const out = mkdtempSync(join(tmpdir(), "botkins-emoji-swift-"));
  try {
    const binary = join(out, "check");
    execFileSync("swiftc", ["-o", binary, join(__dirname, "../modules/botkins-emoji/ios/FirstEmoji.swift"), join(__dirname, "fixtures/first-emoji/main.swift")]);
    assert.deepEqual(JSON.parse(execFileSync(binary, { encoding: "utf8" })),
      ["❤️", "❤", "👍🏽", "☝🏽", "✌️", "🇺🇸", "🏴󠁧󠁢󠁳󠁣󠁴󠁿", "1️⃣", "#️⃣", "👨‍👩‍👧‍👦", "🏳️‍🌈", "🎉", "", "", "", "", "", "", "", "🔥", ""]);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
