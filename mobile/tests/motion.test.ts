// One Animations switch for the phone (battery review, 2026-12-05): the rule behind useMotion, and a
// check that no infinite loop (frame or stepped) under src runs without it. Run by `npm test` (tsx).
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

/**
 * withRepeat(…, -1, …) and Animated.loop(…) are the frame loops this app uses; startSteps and
 * startShimmerSteps are its stepped loops, which repeat until stopped too.
 */
function infiniteLoops(text: string): number {
  let count = (text.match(/Animated\.loop\(|\bstartSteps\(|\bstartShimmerSteps\(/g) ?? []).length;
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
  assert.equal(infiniteLoops("startSteps(value, plan)"), 1);
});

test("every infinite animation loop under src reads useMotion", () => {
  const strays: string[] = [];
  let gated = 0;
  for (const path of files(SRC)) {
    const text = readFileSync(path, "utf8");
    if (!infiniteLoops(text)) continue;
    const name = relative(SRC, path).split("\\").join("/");
    if (GATED_ELSEWHERE[name] || name === "ui/workSteps.ts" || name === "ui/shimmerSteps.ts") continue;
    if (/\buseMotion\(/.test(text)) gated++;
    else strays.push(name);
  }
  assert.deepEqual(strays, [], "an infinite loop that ignores the Animations switch");
  assert.ok(gated >= 5, "the loaders, the shimmer, the working marks and the thinking slider read it");
});

test("chat motion uses gated native animations without JS frames or independent timers", () => {
  const uses: Record<string, RegExp | null> = {
    "features/chat/LiveSegment.tsx": null,
    "features/chat/Ripple.tsx": null,
    "features/chat/AgentMessageRail.tsx": /<BreathDot /,
    "features/chat/RequestPanel.tsx": null,
    "features/chat/TodoList.tsx": /<TurningRing /,
    "features/chat/ActivityWidgets.tsx": /<Shimmer /,
  };
  for (const [name, mark] of Object.entries(uses)) {
    const text = readFileSync(join(SRC, name), "utf8");
    if (mark) assert.match(text, mark, name);
    else assert.doesNotMatch(text, /<BreathDot\b|<Shimmer\b|Animated\.loop\(/, name + " uses a still status mark");
    assert.doesNotMatch(text, /withRepeat\(/, name + " has no frame loop");
    assert.doesNotMatch(text, /ActivityIndicator/, name + " has no spinner");
  }
  const chatMotion = readFileSync(join(SRC, "ui/chatMotion.tsx"), "utf8");
  assert.match(chatMotion, /useMotion\(enabled\)/);
  assert.match(chatMotion, /useNativeDriver: true/);
  assert.doesNotMatch(chatMotion, /requestAnimationFrame|setInterval|withRepeat/);
  // The stepped marks use React Native's native driver, not a Reanimated frame loop.
  const marks = readFileSync(join(SRC, "ui/WorkMarks.tsx"), "utf8");
  assert.match(marks, /useNativeDriver: true/);
  assert.doesNotMatch(marks, /react-native-reanimated/);
  // WorkingPill shares the one-second clock that stops off screen, not a timer of its own.
  assert.doesNotMatch(readFileSync(join(SRC, "features/chat/ActivityWidgets.tsx"), "utf8"), /setInterval\(/);
});
