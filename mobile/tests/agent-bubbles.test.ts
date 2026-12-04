// Agent message display mode (Canvas vs Bubbles), default & per-agent bubble color resolution,
// contrast picking, prefs migration/validation, and Link/MockBackend support.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { remoteArgs } from "../link-host/methods.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import {
  AGENT_BUBBLE_SWATCHES,
  bubbleFitsContent,
  bubbleLabelFor,
  contrastInk,
  isValidHexColor,
  normalizeAgentBubbleColor,
  resolveAgentBubble,
} from "../src/features/chat/agentBubble";
import { contrast } from "../src/ui/themes";
import { phoneModule } from "./render-phone";

const { readPrefs } = phoneModule("../src/state/prefs", {
  "@/state/keep": { readKept: async () => null, keep: async () => {} },
});

test("prefs migration defaults agentMessages to canvas and agentBubbleColor to theme, sanitizing invalid values", () => {
  const empty = readPrefs({});
  assert.equal(empty.agentMessages, "canvas");
  assert.equal(empty.agentBubbleColor, "theme");

  const valid = readPrefs({ agentMessages: "bubbles", agentBubbleColor: "#2563EB" });
  assert.equal(valid.agentMessages, "bubbles");
  assert.equal(valid.agentBubbleColor, "#2563eb");

  const theme = readPrefs({ agentMessages: "canvas", agentBubbleColor: "theme" });
  assert.equal(theme.agentMessages, "canvas");
  assert.equal(theme.agentBubbleColor, "theme");

  const invalid = readPrefs({ agentMessages: "cards", agentBubbleColor: "not-a-color" });
  assert.equal(invalid.agentMessages, "canvas");
  assert.equal(invalid.agentBubbleColor, "theme");

  const shortHex = readPrefs({ agentMessages: 42, agentBubbleColor: "#fff" });
  assert.equal(shortHex.agentMessages, "canvas");
  assert.equal(shortHex.agentBubbleColor, "theme");
});

test("agent bubble color resolution prioritizes per-bot color over default color over theme surface", () => {
  const surface = "#FFF8EA";
  const ink = "#42291F";

  // Both unset -> theme surface & theme ink
  assert.deepEqual(resolveAgentBubble(undefined, "theme", surface, ink), {
    backgroundColor: surface,
    textColor: ink,
    isCustom: false,
  });

  // Default custom color used when bot has none
  const fromDefault = resolveAgentBubble(undefined, "#2563eb", surface, ink);
  assert.equal(fromDefault.backgroundColor, "#2563eb");
  assert.equal(fromDefault.textColor, "#FFFFFF");
  assert.equal(fromDefault.isCustom, true);

  // Per-bot color overrides default color
  const fromBot = resolveAgentBubble("#FDE047", "#2563eb", surface, ink);
  assert.equal(fromBot.backgroundColor, "#fde047");
  assert.equal(fromBot.textColor, "#111827");
  assert.equal(fromBot.isCustom, true);

  // Invalid bot color falls back to valid default color
  const fallbackToDefault = resolveAgentBubble("invalid", "#0d9488", surface, ink);
  assert.equal(fallbackToDefault.backgroundColor, "#0d9488");
  assert.equal(fallbackToDefault.isCustom, true);
});

test("contrastInk picks high-contrast foreground for light and dark colors and every curated swatch", () => {
  assert.equal(contrastInk("#000000"), "#FFFFFF");
  assert.equal(contrastInk("#FFFFFF"), "#111827");
  assert.equal(contrastInk("#FDE047"), "#111827");
  assert.equal(contrastInk("#1E3A8A"), "#FFFFFF");

  for (const swatch of AGENT_BUBBLE_SWATCHES) {
    assert.ok(isValidHexColor(swatch.hex), swatch.name);
    const fg = contrastInk(swatch.hex);
    assert.ok(contrast(fg, swatch.hex) >= 4.5, `${swatch.name} (${swatch.hex}) contrast with ${fg} must be >= 4.5`);
  }
});

test("bubbleFitsContent shrinks only plain one-paragraph replies", () => {
  assert.equal(bubbleFitsContent("Merged and deployed."), true);
  assert.equal(bubbleFitsContent("See `main` at e5f9035."), true);
  assert.equal(bubbleFitsContent("Merged and deployed.\n\n- **PR:** #18\n- **Deploy:** done"), false);
  assert.equal(bubbleFitsContent("1. one\n2. two"), false);
  assert.equal(bubbleFitsContent("| a | b |\n| - | - |\n| 1 | 2 |"), false);
  assert.equal(bubbleFitsContent("```\ncode\n```"), false);
  assert.equal(bubbleFitsContent("First.\n\nSecond."), false);
  assert.equal(bubbleFitsContent("Short", true), false);
});

test("normalizeAgentBubbleColor and bubbleLabelFor format values cleanly", () => {
  assert.equal(normalizeAgentBubbleColor("#AABBCC"), "#aabbcc");
  assert.equal(normalizeAgentBubbleColor("theme"), "theme");
  assert.equal(normalizeAgentBubbleColor("red"), "theme");
  assert.equal(bubbleLabelFor(undefined), "Default");
  assert.equal(bubbleLabelFor(""), "Default");
  assert.equal(bubbleLabelFor("#2563eb"), "Cobalt");
  assert.equal(bubbleLabelFor("#123456"), "#123456");
});

test("mobile link-host validates and persists bot bubbleColor and desktop agentMessages/agentBubble", async () => {
  assert.deepEqual(remoteArgs("updateBot", ["b1", { bubbleColor: "#7C3AED" }]), ["b1", { bubbleColor: "#7c3aed" }]);
  assert.deepEqual(remoteArgs("updateBot", ["b1", { bubbleColor: "" }]), ["b1", { bubbleColor: null }]);
  assert.throws(() => remoteArgs("updateBot", ["b1", { bubbleColor: "bad" }]), /#rrggbb/);

  const backend = new MockBackend();
  const botId = backend.snapshot().bots[0].id;
  await backend.call("updateBot", [botId, { bubbleColor: "#0D9488" }]);
  assert.equal(backend.snapshot().bots.find((b) => b.id === botId)?.bubbleColor, "#0d9488");
  await backend.call("updateBot", [botId, { bubbleColor: "" }]);
  assert.equal(backend.snapshot().bots.find((b) => b.id === botId)?.bubbleColor, undefined);

  await backend.call("setPreferences", [{ appearance: { agentMessages: "bubbles", agentBubble: "#475569" } }]);
  assert.equal(backend.snapshot().settings.appearance.agentMessages, "bubbles");
  assert.equal(backend.snapshot().settings.appearance.agentBubble, "#475569");
  await assert.rejects(() => backend.call("setPreferences", [{ appearance: { agentMessages: "cards" } }]), /Invalid appearance/);
  await assert.rejects(() => backend.call("setPreferences", [{ appearance: { agentBubble: "blue" } }]), /Invalid appearance/);
});

test("Appearance screen no longer renders the dead Row button under Controls", () => {
  const source = readFileSync(new URL("../src/features/settings/Appearance.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(source, /title="Row"/);
  assert.doesNotMatch(source, /\bSunMoon\b/);
});
