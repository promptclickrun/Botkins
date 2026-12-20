// Onboarding provider grouping for Welcome (src/shared/onboardingChoices.ts).
import test from "node:test";
import assert from "node:assert/strict";
import {
  FREE_OR_LOCAL_PROVIDER_IDS,
  PROVIDER_GROUP_COPY,
  SUBSCRIPTION_PROVIDER_IDS,
  isFreeOrLocalProvider,
  splitOnboardingProviders,
} from "../src/shared/onboardingChoices.ts";

test("splits subscription, free/local and more providers cleanly while keeping the three main as equals", () => {
  const input = [
    { id: "copilot", name: "GitHub Copilot" },
    { id: "codex", name: "ChatGPT" },
    { id: "claude", name: "Claude" },
    { id: "opencode", name: "OpenCode" },
    { id: "grok", name: "Grok" },
    { id: "openrouter", name: "OpenRouter", keyed: { keyOptional: false } },
    { id: "foundry", name: "Azure Foundry", keyed: { keyOptional: false } },
    { id: "openai-api", name: "OpenAI endpoint", keyed: { keyOptional: true } },
  ];

  const grouped = splitOnboardingProviders(input);

  assert.deepEqual(
    grouped.subscription.map((p) => p.id),
    ["codex", "claude", "copilot"],
    "three main providers stay in alphabetical setup order",
  );
  assert.deepEqual(
    grouped.freeOrLocal.map((p) => p.id),
    ["opencode", "openai-api"],
    "free and local-compatible providers land in the freeOrLocal group",
  );
  assert.deepEqual(
    grouped.more.map((p) => p.id),
    ["grok", "openrouter", "foundry"],
    "remaining paid/API providers stay in More providers",
  );
});

test("any keyed provider with keyOptional true is treated as free/local", () => {
  assert.equal(isFreeOrLocalProvider({ id: "custom-local", keyed: { keyOptional: true } }), true);
  assert.equal(isFreeOrLocalProvider({ id: "openrouter", keyed: { keyOptional: false } }), false);
  assert.equal(isFreeOrLocalProvider({ id: "opencode" }), true);
  assert.deepEqual([...SUBSCRIPTION_PROVIDER_IDS], ["codex", "claude", "copilot"]);
  assert.deepEqual([...FREE_OR_LOCAL_PROVIDER_IDS], ["opencode", "openai-api"]);
});

test("handles undefined or empty provider lists and keeps plain-English copy without em-dashes", () => {
  assert.deepEqual(splitOnboardingProviders(undefined), { subscription: [], freeOrLocal: [], more: [] });
  assert.deepEqual(splitOnboardingProviders([]), { subscription: [], freeOrLocal: [], more: [] });

  assert.equal(PROVIDER_GROUP_COPY.subscription.title, "Use my AI subscription");
  assert.equal(PROVIDER_GROUP_COPY.subscription.subtitle, "Sign in with ChatGPT, Claude or GitHub Copilot");
  assert.equal(PROVIDER_GROUP_COPY.freeOrLocal.title, "Start with free or local models");
  assert.equal(PROVIDER_GROUP_COPY.freeOrLocal.subtitle, "No AI subscription needed. Switch any time.");

  for (const group of Object.values(PROVIDER_GROUP_COPY)) {
    assert.doesNotMatch(group.title, /\u2014/);
    assert.doesNotMatch(group.subtitle, /\u2014/);
  }
});
