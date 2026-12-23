// The model providers and their models, loaded once per computer and shared by every picker, Settings
// and the welcome. Both lists are asked again whenever that computer's providers revision goes up (a
// sign-in finished, a slow provider finished starting, one was switched on or off).
//
// In the unified view (bots of several computers in one window) each computer has its own lists: a
// bot's or chat's picker shows the models of the computer that runs it (`listHost`), never those of
// the computer Settings applies to. A list is kept per computer (`hostLists`) and is never shown for
// another one: while one loads the picker shows its loading grid.
import { friendlyModel } from "../desktop/modelnames.mjs";
import { useEffect, useSyncExternalStore } from "react";
import type { ModelChoice, ModelInfo, ProviderCliUpdateOptions, ProviderCliUpdateResult, ProviderStatus, ProviderUsage, ResetCreditOutcome, State } from "./types";
import { createHostLists, hostListKey, hostListsWatch, listHost, type HostListSignal } from "./shared/hostLists";
import { CHATGPT_BANKED_RESETS_CAP } from "./shared/resetCredits";

export { listHost };

/** A main-process error as a sentence: drops Electron's "Error invoking remote method …" prefix. */
export function plainError(e: unknown) {
  return String(e instanceof Error ? e.message : e)
    .replace(/^Error invoking remote method '[^']+':\s*/, "")
    .replace(/^Error:\s*/, "")
    .trim();
}

const api = () => window.botkins;
const hostArg = (hostId: string | undefined) => (hostId ? { hostId } : undefined);
// GitHub Copilot always signs in through the browser, though its status may not say so yet.
const normalize = (p: ProviderStatus): ProviderStatus =>
  p.id === "copilot" && p.enabled && p.installed && !p.signIn && !p.starting && !p.error ? { ...p, signIn: "browser" } : p;

const onFirstUse = () => watchRevision();
const catalogs = createHostLists<ModelInfo[]>((hostId) => api().models(hostArg(hostId)), { onFirstUse, plainError });
const computerCatalogs = createHostLists<ModelInfo[]>((hostId, refresh) => api().models({ ...hostArg(hostId), computerUse: true, refresh }), { onFirstUse, plainError });
const statuses = createHostLists<ProviderStatus[]>(
  (hostId, refresh) => (hostId ? api().providers(refresh, { hostId }) : api().providers(refresh)).then((list) => list.map(normalize)),
  { onFirstUse, plainError },
);
// Each connected provider's plan and what is left of its limits (docs/PROVIDER_USAGE.md).
const limits = createHostLists<ProviderUsage[]>(
  (hostId, refresh) => api().providerUsage(refresh || hostId ? { ...(refresh && { refresh: true }), ...hostArg(hostId) } : undefined),
  { onFirstUse, plainError },
);

/** Plans and limits older than this are read again (desktop/providerusage.mjs has the same). */
const USAGE_STALE_MS = 2 * 60_000;

let watching = false;
/** Asks a computer's lists again when its providers changed, and forgets them when it went away. */
function watchRevision() {
  if (watching) return;
  watching = true;
  const watch = hostListsWatch();
  api().subscribe((state) => {
    for (const signal of watch(state as Pick<State, "remote" | "providers">)) apply(signal);
  });
  // The app read a provider's limits again behind an earlier answer.
  api().onProviderUsage?.(() => limits.revalidateLoaded());
}

function apply(signal: HostListSignal) {
  if (signal.kind === "reset") {
    // Another computer now answers for this key: its old list must never show, not even for a moment.
    catalogs.reset(signal.key);
    computerCatalogs.reset(signal.key);
    statuses.reset(signal.key);
    limits.reset(signal.key);
    return;
  }
  // Only a computer whose lists were shown or loaded is asked: one nobody looked at costs nothing.
  catalogs.reloadIfUsed(signal.key);
  computerCatalogs.reloadIfUsed(signal.key);
  statuses.reloadIfUsed(signal.key);
  // A provider that was signed in, out or switched has other limits (or none).
  if (limits.get(signal.key).value) void limits.reload(signal.key);
}

/**
 * Refreshes model lists on demand (all enabled connected providers, or one named provider),
 * updates the shared `catalogs` store immediately so every open ModelPicker reflects new models
 * right away, and returns the refreshed catalog (throws on failure for inline UI feedback).
 */
export async function refreshModels(options?: { provider?: string; hostId?: string; computerUse?: boolean }): Promise<ModelInfo[]> {
  const key = hostListKey(options?.hostId);
  const args = {
    refresh: true as const,
    ...(options?.provider ? { provider: options.provider } : {}),
    ...(options?.hostId ? { hostId: options.hostId } : {}),
  };
  if (options?.computerUse) return computerCatalogs.update(key, () => api().models({ ...args, computerUse: true }));
  return catalogs.update(key, () => api().models(args));
}

/**
 * Starts a wait-for-idle CLI update for a CLI-backed model provider and reloads provider statuses.
 */
export async function updateProviderCli(providerId: string, options?: ProviderCliUpdateOptions): Promise<ProviderCliUpdateResult> {
  // Older hosts take the provider alone, so an options argument goes only with a channel.
  const result = await (options?.channel ? api().updateProviderCli(providerId, { channel: options.channel }) : api().updateProviderCli(providerId));
  void statuses.reload(hostListKey(undefined), false).catch(() => {});
  return result;
}

/** Ask both lists again now (after an action that changes them, in case no revision arrives). */
export function reloadProviders(refresh = false, hostId?: string) {
  const key = hostListKey(hostId);
  return Promise.all([statuses.reload(key, refresh), catalogs.reload(key)]).then(() => {});
}

/**
 * Every model of every switched-on, connected provider, in one list. `hostId` (from `listHost`) is the
 * computer whose models these are; without it, the computer Settings applies to.
 */
export function useModelCatalog(hostId?: string, computerUse = false) {
  const key = hostListKey(hostId);
  const lists = computerUse ? computerCatalogs : catalogs;
  const entry = useSyncExternalStore(lists.subscribe(key), lists.getter(key));
  return {
    models: entry.value ?? [],
    /** True until the first answer arrives. */
    loading: entry.value === undefined && !entry.error,
    /** A reload is running (the old list is still shown). */
    refreshing: entry.loading,
    error: entry.error,
    reload: () => lists.reload(key),
  };
}

/** Every model provider Botkins knows, switched on or off, in the registry's order. `hostId` as for useModelCatalog. */
export function useProviders(hostId?: string) {
  const key = hostListKey(hostId);
  const entry = useSyncExternalStore(statuses.subscribe(key), statuses.getter(key));
  return {
    providers: entry.value,
    loading: entry.value === undefined && !entry.error,
    error: entry.error,
    /** `refresh` asks each provider again instead of using the half-minute answer. */
    reload: (refresh = false) => statuses.reload(key, refresh),
  };
}

/**
 * Every connected provider's plan and limits. A screen that shows them asks when it opens; the
 * app answers from what it knows and reads a provider again when its answer is old, so asking is cheap.
 */
export function useProviderUsage(hostId?: string) {
  const key = hostListKey(hostId);
  const entry = useSyncExternalStore(limits.subscribe(key), limits.getter(key));
  useEffect(() => {
    // The first subscriber already made the store ask.
    if (limits.get(key).value) void limits.revalidate(key);
    // While they are on screen they are asked for again as they age; a window out of sight asks nothing.
    const again = () => {
      if (document.visibilityState === "visible") void limits.revalidate(key);
    };
    const timer = setInterval(again, USAGE_STALE_MS);
    document.addEventListener("visibilitychange", again);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", again);
    };
  }, [key]);
  return {
    usage: entry.value,
    /** True until the first answer arrives. */
    loading: entry.value === undefined && !entry.error,
    refreshing: entry.loading,
    error: entry.error,
    /** Reads every provider again now. */
    refresh: () => limits.reload(key, true),
  };
}

/** Whether the current owner view can redeem ChatGPT banked resets on the target host. */
export function canRedeemBankedResets(state: Pick<State, "remote" | "team"> | undefined | null, hostId?: string): boolean {
  if (state?.team && "me" in state.team) return false;
  const remote = state?.remote;
  if (remote?.unified) {
    const target = hostId || remote.settingsHost || "local";
    if (target === "local") return true;
    const host = remote.unifiedHosts?.find((h) => h.id === target) ?? remote.hosts?.find((h) => h.id === target);
    return !!host && !host.member && !!host.capabilities?.includes(CHATGPT_BANKED_RESETS_CAP);
  }
  if (remote?.using) {
    return !remote.using.member && remote.using.capabilities.includes(CHATGPT_BANKED_RESETS_CAP);
  }
  return true;
}

/** Redeems a banked reset credit on the target host and refreshes cached usage immediately. */
export async function redeemBankedReset(options: {
  provider: string;
  creditId?: string;
  idempotencyKey?: string;
  hostId?: string;
}): Promise<{ outcome: ResetCreditOutcome; usage?: ProviderUsage }> {
  const result = await api().consumeProviderResetCredit(options);
  const key = hostListKey(options.hostId);
  await limits.reload(key, false).catch(() => {});
  return result;
}

/** The providers as they were last read, for code that has just asked for them again. */
export const currentProviders = (hostId?: string) => statuses.get(hostListKey(hostId)).value;

/** Opens Settings › Model providers from anywhere (src/app.tsx listens). */
export function openProviderSettings() {
  window.dispatchEvent(new CustomEvent("botkins-open-settings", { detail: "account" }));
}

/** The friendly words for a thinking level; anything else is shown as given, capitalized. */
const EFFORTS: Record<string, string> = { xhigh: "Extra high", max: "Max", none: "None", minimal: "Minimal" };
export function effortLabel(effort: string) {
  return EFFORTS[effort] ?? effort.charAt(0).toUpperCase() + effort.slice(1);
}

/**
 * The catalog entry a choice names. A choice saved without a provider belongs to the default
 * provider; two providers can have a model with the same id.
 */
export function findModel(models: ModelInfo[], choice?: ModelChoice, defaultProvider?: string) {
  if (!choice) return undefined;
  // An alias's entry also answers for the model it stands for ("opus" for "claude-opus-5-5", desktop/model-ids.mjs).
  const exact = models.filter((m) => m.id === choice.model);
  const same = exact.length ? exact : models.filter((m) => m.resolvedModel === choice.model);
  const provider = choice.provider ?? defaultProvider;
  return provider ? same.find((m) => m.provider === provider) ?? (choice.provider ? undefined : same[0]) : same[0];
}

/**
 * A choice's model name, as people read it: "Claude Opus 5.5". While the catalog loads, or for a
 * model it no longer has, the id is made readable ("gpt-6.2-sol" reads "GPT-6.2 Sol"); an id is
 * never shown as it is.
 */
export { friendlyModel };
export function modelName(choice: ModelChoice, models: ModelInfo[] = [], defaultProvider?: string) {
  if (choice.model === "auto" && (choice.provider ?? defaultProvider ?? "copilot") === "copilot") return "Auto";
  return findModel(models, choice, defaultProvider)?.name ?? friendlyModel(choice.model);
}

/** The provider ids whose names people know, for a choice that hasn't loaded yet. */
export const PROVIDER_NAMES: Record<string, string> = {
  copilot: "GitHub Copilot",
  codex: "ChatGPT",
  claude: "Claude",
  opencode: "OpenCode",
  openrouter: "OpenRouter",
  foundry: "Azure Foundry",
  "openai-api": "OpenAI endpoint",
};

/**
 * The three providers offered first wherever a person sets the app up, in the order they are
 * shown: ChatGPT, Claude, GitHub Copilot. They are equals: none is recommended or chosen ahead.
 * (The same order as SETUP_ORDER in desktop/providers/index.mjs.)
 */
export const SETUP_PROVIDERS = ["codex", "claude", "copilot"];
/** Those three first, in that order, then the rest as they come. */
export function inSetupOrder<T extends { id: string }>(list: T[]): T[] {
  const place = (p: T) => (SETUP_PROVIDERS.includes(p.id) ? SETUP_PROVIDERS.indexOf(p.id) : SETUP_PROVIDERS.length);
  return list.map((p, index) => ({ p, index })).sort((a, b) => place(a.p) - place(b.p) || a.index - b.index).map(({ p }) => p);
}

/** A switched-on provider counts as connected when it can answer. */
export const isConnected = (p: ProviderStatus) => p.enabled && p.connected;

/** One line about a provider, for a provider that doesn't describe itself. */
const DESCRIPTIONS: Record<string, string> = {
  copilot: "Your GitHub Copilot plan, or Copilot Free.",
  codex: "Your ChatGPT plan, through the Codex CLI.",
  claude: "Your Claude plan, through Claude Code.",
  opencode: "Free models, and the model services you connect.",
};
export const describe = (p: Pick<ProviderStatus, "id" | "description">) => p.description || DESCRIPTIONS[p.id] || "";

/** The tool a provider runs on, for "Get …" buttons. */
const TOOLS: Record<string, string> = { codex: "the Codex CLI", claude: "Claude Code", opencode: "OpenCode" };
export const toolName = (p: Pick<ProviderStatus, "id" | "name">) => TOOLS[p.id] ?? p.name;

/** "Sign in with GitHub" for Copilot, "Sign in to ChatGPT" for the others. */
export const signInLabel = (p: Pick<ProviderStatus, "id" | "name">) => (p.id === "copilot" ? "Sign in with GitHub" : "Sign in to " + p.name);

/** A token count as people read it: 1,000,000 → "1M", 936,000 → "936K", 1,048,576 → "1.05M". */
export function tokenCount(tokens: number) {
  if (tokens >= 1_000_000) return String(Math.round(tokens / 10_000) / 100) + "M";
  if (tokens >= 1000) return Math.round(tokens / 1000) + "K";
  return String(tokens);
}

/**
 * What a model's provider states about it, as short facts for a list: [text, the exact value].
 * A fact the provider doesn't state isn't in the list. `providerName` drops a maker that only
 * repeats the provider ("Anthropic" under Claude says nothing).
 */
export function modelFacts(m: ModelInfo): { text: string; exact: string }[] {
  const exact = (n: number, what: string) => n.toLocaleString() + " tokens " + what;
  const facts: { text: string; exact: string }[] = [];
  if (m.contextWindow) facts.push({ text: tokenCount(m.contextWindow) + " context", exact: exact(m.contextWindow, "of context") });
  if (m.maxPrompt && m.maxPrompt !== m.contextWindow) facts.push({ text: tokenCount(m.maxPrompt) + " per request", exact: exact(m.maxPrompt, "at most in one request") });
  if (m.maxOutput) facts.push({ text: tokenCount(m.maxOutput) + " reply", exact: exact(m.maxOutput, "at most in one reply") });
  if (m.vision === true) facts.push({ text: "Pictures", exact: "Takes pictures" });
  if (m.vision === false) facts.push({ text: "Text only", exact: "Doesn't take pictures" });
  if (m.tools === false) facts.push({ text: "No tools", exact: "Can't call tools" });
  if (m.vendor && m.vendor.toLowerCase() !== (m.providerName ?? "").toLowerCase()) facts.push({ text: m.vendor, exact: "Made by " + m.vendor });
  if (m.tier) {
    const price = ["low", "medium", "high"].includes(m.tier.toLowerCase());
    facts.push({ text: price ? m.tier[0].toUpperCase() + m.tier.slice(1).toLowerCase() + " price" : m.tier, exact: (m.providerName ?? "The provider") + "'s " + (price ? "price class" : "class") + ": " + m.tier });
  }
  if (m.knowledge) facts.push({ text: "Knowledge to " + m.knowledge, exact: "Knowledge cut-off: " + m.knowledge });
  return facts;
}
