// Guided first launch (docs/superpowers specs, design B), shared by the desktop and the phone:
// whether a computer has a chat model a new bot can use, what went wrong with a provider attempt,
// where the phone goes after device access, and how its access list is grouped. Plain logic with
// no React, DOM or native imports.

export type SetupProvider = {
  id: string;
  name?: string;
  enabled: boolean;
  connected: boolean;
  installed?: boolean;
  starting?: boolean;
  error?: string;
};
export type SetupModel = { id: string; provider?: string; available?: boolean; computerDuplex?: boolean };

/** Ids that name a decision-only or a realtime-only model: they never hold a chat (desktop/providers/keyed). */
const NOT_CHAT = /decision|systemone|system-one|(^|[/_-])jev([._-]|$)|realtime/i;

/** A model a new bot can chat with: listed, available, and not a router, decision or realtime entry. */
export function isChatModel(model: SetupModel) {
  return !!model.id && model.available !== false && model.provider !== "botkins-router" && !model.computerDuplex && !NOT_CHAT.test(model.id);
}

export type ChatReadiness =
  | { state: "loading" }
  | { state: "ready"; provider: string; models: number }
  | { state: "starting"; provider?: string }
  | { state: "no-provider" }
  | { state: "no-models"; provider: string }
  | { state: "failed"; provider: string; error: string };

/**
 * Whether the computer can run a new bot's chat. A connected flag or a saved key alone is not
 * enough: the source must be switched on, connected, and list at least one chat model. With
 * `provider`, only that source counts, so a failed setup isn't hidden behind another provider's
 * models; without it, any working source does. Never sends a prompt.
 */
export function chatReadiness(providers: readonly SetupProvider[] | undefined, models: readonly SetupModel[] | undefined, provider?: string): ChatReadiness {
  if (!providers || !models) return { state: "loading" };
  const usable = (p: SetupProvider) => p.enabled && p.connected && !p.error;
  const count = (id: string) => models.filter((m) => m.provider === id && isChatModel(m)).length;
  if (provider) {
    const p = providers.find((x) => x.id === provider);
    if (!p || !p.enabled) return { state: "no-provider" };
    if (p.starting) return { state: "starting", provider };
    if (p.error) return { state: "failed", provider, error: p.error };
    if (!p.connected) return { state: "no-provider" };
    const n = count(provider);
    return n ? { state: "ready", provider, models: n } : { state: "no-models", provider };
  }
  const working = providers.filter(usable);
  for (const p of working) {
    const n = count(p.id);
    if (n) return { state: "ready", provider: p.id, models: n };
  }
  const starting = providers.find((p) => p.enabled && p.starting);
  if (starting) return { state: "starting", provider: starting.id };
  if (working.length) return { state: "no-models", provider: working[0].id };
  const failed = providers.find((p) => p.enabled && p.error);
  if (failed) return { state: "failed", provider: failed.id, error: failed.error! };
  return { state: "no-provider" };
}

export type SetupProblem = "cancelled" | "entitlement" | "auth" | "unreachable" | "no-models" | "other";

/** What kind of failure a provider attempt hit, from its message. Never echoes a secret back. */
export function setupProblem(message: string): SetupProblem {
  if (/cancel|denied|declined|aborted/i.test(message)) return "cancelled";
  if (/no (chat )?models|zero models|empty model/i.test(message)) return "no-models";
  if (/subscription|\bplan\b|not entitled|entitle|seat|licen[cs]e|forbidden|\b403\b/i.test(message)) return "entitlement";
  if (/ENOTFOUND|ECONN|EAI_AGAIN|timed? ?out|network|offline|unreachable|refused|couldn.t reach|fetch failed/i.test(message)) return "unreachable";
  if (/\b401\b|unauthori[sz]ed|invalid (api )?key|incorrect (api )?key|auth|sign.?in|token/i.test(message)) return "auth";
  return "other";
}

/** One plain sentence and the correction to offer, per problem kind. */
export const SETUP_PROBLEM_WORDS: Record<SetupProblem, { text: string; action: string }> = {
  cancelled: { text: "Sign-in was cancelled.", action: "Try again" },
  entitlement: { text: "This account's plan can't be used here. Check your plan, or choose another provider.", action: "Choose another provider" },
  auth: { text: "The sign-in or key wasn't accepted. Check it and try again.", action: "Try again" },
  unreachable: { text: "Botkins couldn't reach the provider. Check the address or your connection.", action: "Try again" },
  "no-models": { text: "No chat models found. Check the server address or add a model by name.", action: "Check models" },
  other: { text: "Setup didn't finish.", action: "Try again" },
};

/**
 * The phone after Done on device access, from a fresh view of the connected workspace for the
 * signed-in person. `status` is the work availability ("live" only once each relevant computer
 * has synced its bots and the person's role), `bots` the bots this person can see, `canCreate`
 * whether some live computer lets them create one.
 */
export type AfterAccessInput = { status: "live" | "partial" | "offline" | "unknown"; bots: number; canCreate: boolean; owner: boolean; ready: ChatReadiness };
export type AfterAccess = { to: "wait"; offline: boolean } | { to: "home"; repair?: boolean } | { to: "empty-home" } | { to: "first-bot"; provider: boolean };

export function afterAccess({ status, bots, canCreate, owner, ready }: AfterAccessInput): AfterAccess {
  // Any bot the person can reach is enough, even while another computer still loads.
  if (bots > 0) return { to: "home", repair: owner && (ready.state === "no-provider" || ready.state === "failed" || ready.state === "no-models") };
  // Never claim an empty workspace from a missing part or an unresolved role.
  if (status !== "live") return { to: "wait", offline: status === "offline" };
  if (!canCreate) return { to: "empty-home" };
  return { to: "first-bot", provider: owner && ready.state !== "ready" && ready.state !== "loading" };
}

export type AccessGroup = "planning" | "personal" | "actions";
export const ACCESS_GROUPS: { id: AccessGroup; title: string; sources: readonly string[] }[] = [
  { id: "planning", title: "Planning & people", sources: ["calendar", "reminders", "contacts", "alarms"] },
  { id: "personal", title: "Personal data & media", sources: ["location", "photos", "health", "music"] },
  { id: "actions", title: "Actions on this phone", sources: ["mail", "messages", "homekit"] },
];

/** The eligible sources in B's groups and display order. Empty groups are left out. */
export function groupSources<S extends string>(eligible: readonly S[]): { id: AccessGroup; title: string; sources: S[] }[] {
  return ACCESS_GROUPS.map((g) => ({ id: g.id, title: g.title, sources: g.sources.filter((s): s is S => (eligible as readonly string[]).includes(s)) })).filter((g) => g.sources.length > 0);
}

/**
 * Whether setup finished on a paired phone counts as finished on this computer: not onboarded yet,
 * not using another computer, a bot exists, and a provider lists a chat model here. A connected flag
 * alone never counts. A workspace that was set up already never runs this.
 */
export function phoneFinishedSetup(input: { onboarded: boolean; remote: boolean; bots: number; providers?: readonly SetupProvider[]; models?: readonly SetupModel[] }) {
  return !input.onboarded && !input.remote && input.bots > 0 && chatReadiness(input.providers, input.models).state === "ready";
}
