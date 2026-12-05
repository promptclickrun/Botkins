// One Animations switch for the phone (battery review, 2026-12-05): the rule behind useMotion, and a
// check that no infinite loop under src runs without it. Run by `npm test` (tsx).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { motionAllowed } from "../src/ui/motion";

const SRC = join(import.meta.dirname, "..", "src");

/**
 * Files whose infinite loops are gated another way, with the reason. BotAvatar reads the same
 * switch (prefs.avatarAnimations), Reduce Motion, useOnShow and useAppActive itself (avatarCanMove),
 * and also needs a per-call `animated` that useMotion has no place for.
 */
const GATED_ELSEWHERE: Record<string, string> = {
  "ui/BotAvatar.tsx": "avatarCanMove + useOnShow + useAppActive, the same four inputs",
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** withRepeat(…, -1, …) and Animated.loop(…) are the two infinite loops this app uses. */
function infiniteLoops(text: string): number {
  let count = (text.match(/Animated\.loop\(/g) ?? []).length;
  for (let at = text.indexOf("withRepeat("); at !== -1; at = text.indexOf("withRepeat(", at + 1)) {
    // Read the call's arguments to its closing parenthesis, and count it when the second is -1.
    let depth = 0;
    let comma = -1;
    let end = at + "withRepeat(".length;
    for (let i = end - 1; i < text.length; i++) {
      const c = text[i];
      if (c === "(") depth++;
      else if (c === ")" && --depth === 0) {
        end = i;
        break;
      } else if (c === "," && depth === 1 && comma === -1) comma = i;
    }
    const second = comma === -1 ? "" : text.slice(comma + 1, end).split(",")[0].trim();
    if (second === "-1") count++;
  }
  return count;
}

test("motion runs only with the switch on, Reduce Motion off, the screen shown and the app in front", () => {
  const all = { enabled: true, setting: true, reduced: false, shown: true, active: true };
  assert.equal(motionAllowed(all), true);
  assert.equal(motionAllowed({ ...all, setting: false }), false, "Settings › Appearance › Animations");
  assert.equal(motionAllowed({ ...all, reduced: true }), false, "Reduce Motion");
  assert.equal(motionAllowed({ ...all, shown: false }), false, "a screen that can't be seen");
  assert.equal(motionAllowed({ ...all, active: false }), false, "the app in the back");
  assert.equal(motionAllowed({ ...all, enabled: false }), false, "a component that asks for nothing");
});

test("the loop counter finds infinite loops and leaves finite ones", () => {
  assert.equal(infiniteLoops("x.value = withRepeat(withTiming(1, { duration: 9 }), -1, false);"), 1);
  assert.equal(infiniteLoops("withRepeat(withSequence(withTiming(1, { duration: 4 }), withTiming(0, {})), 3, false)"), 0);
  assert.equal(infiniteLoops("Animated.loop(pass)"), 1);
});

test("every infinite animation loop under src reads useMotion", () => {
  const strays: string[] = [];
  let gated = 0;
  for (const path of files(SRC)) {
    const text = readFileSync(path, "utf8");
    if (!infiniteLoops(text)) continue;
    const name = relative(SRC, path).split("\\").join("/");
    if (GATED_ELSEWHERE[name]) continue;
    if (/\buseMotion\(/.test(text)) gated++;
    else strays.push(name);
  }
  assert.deepEqual(strays, [], "an infinite loop that ignores the Animations switch");
  assert.ok(gated >= 3, "the loaders and the thinking slider read it");
});

test("the status marks shown while a bot works hold still", () => {
  for (const name of ["features/chat/StatusCapsule.tsx", "features/chat/AgentMessageRail.tsx", "features/chat/TodoList.tsx", "features/chat/RequestPanel.tsx", "features/chat/ActivityWidgets.tsx"]) {
    const text = readFileSync(join(SRC, name), "utf8");
    assert.equal(infiniteLoops(text), 0, name);
    assert.doesNotMatch(text, /ActivityIndicator/, name + " has no spinner");
  }
  // WorkingPill shares the one-second clock that stops off screen, not a timer of its own.
  assert.doesNotMatch(readFileSync(join(SRC, "features/chat/ActivityWidgets.tsx"), "utf8"), /setInterval\(/);
});
