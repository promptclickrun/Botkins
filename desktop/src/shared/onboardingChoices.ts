// Pure helper for grouping model providers on the Welcome onboarding step.
// Keeps the three main subscription providers (ChatGPT, Claude, GitHub Copilot) as equals,
// surfaces free or local providers in a second plain-English group, and leaves other paid/API
// providers under More providers.

export type OnboardingProvider = {
  id: string;
  keyed?: { keyOptional?: boolean };
};

/**
 * The three main subscription providers offered first as equals, in alphabetical order.
 * Kept in sync with SETUP_PROVIDERS in src/providers.ts and SETUP_ORDER in desktop/providers/index.mjs.
 */
export const SUBSCRIPTION_PROVIDER_IDS = ["codex", "claude", "copilot"] as const;

/**
 * Providers that work with free models or a local server (Ollama, LM Studio, vLLM, etc.)
 * without requiring a paid AI subscription.
 */
export const FREE_OR_LOCAL_PROVIDER_IDS = ["opencode", "openai-api"] as const;

export const PROVIDER_GROUP_COPY = {
  subscription: {
    title: "Use my AI subscription",
    subtitle: "Sign in with ChatGPT, Claude or GitHub Copilot",
  },
  freeOrLocal: {
    title: "Start with free or local models",
    subtitle: "No AI subscription needed. Switch any time.",
  },
} as const;

export function isFreeOrLocalProvider(provider: OnboardingProvider): boolean {
  if ((FREE_OR_LOCAL_PROVIDER_IDS as readonly string[]).includes(provider.id)) return true;
  if (provider.keyed?.keyOptional === true) return true;
  return false;
}

/**
 * Splits providers into:
 * - subscription: the three main providers (codex, claude, copilot) in setup order
 * - freeOrLocal: providers that offer free models or connect to a local server (e.g. OpenCode, OpenAI endpoint)
 * - more: remaining paid/API providers (e.g. OpenRouter, Azure Foundry, ACP agents)
 */
export function splitOnboardingProviders<T extends OnboardingProvider>(
  providers: readonly T[] | undefined,
): { subscription: T[]; freeOrLocal: T[]; more: T[] } {
  if (!providers?.length) return { subscription: [], freeOrLocal: [], more: [] };
  const subscription = SUBSCRIPTION_PROVIDER_IDS.map((id) => providers.find((p) => p.id === id)).filter((p): p is T => !!p);
  const subscriptionSet = new Set<string>(SUBSCRIPTION_PROVIDER_IDS);
  const freeOrLocal: T[] = [];
  const more: T[] = [];
  for (const p of providers) {
    if (subscriptionSet.has(p.id)) continue;
    if (isFreeOrLocalProvider(p)) freeOrLocal.push(p);
    else more.push(p);
  }
  return { subscription, freeOrLocal, more };
}
