// Both clients edit the stored override, never a copy of the effective model.
export const scopeNames = {
  chat: "This chat", bot: "Bot default", global: "Global default", message: "Next message", routine: "This routine",
  routines: "Routines model", subagents: "Subagents model", computerUse: "Computer use model", avatar: "Avatar generation", compaction: "Compaction model", upkeep: "Upkeep model",
  backup: "Backup model", botBackup: "Bot backup",
} as const;
export type PickerScope = keyof typeof scopeNames;
export type PickerAccess = {
  member: boolean; memberId?: string; manage: boolean; routine: boolean; chat: boolean;
  capabilities?: readonly string[]; // Local desktop has no Link capability list.
};
type Choice = { model: string; provider?: string; source?: string; reasoningEffort?: string };
type Speed = "off" | "fast" | "ultrafast";
type Selection = { model?: Choice; fastMode?: Speed; backupModel?: Choice };
export type PickerDefaults = Selection & { routineModel?: Choice; subagentModel?: Choice; computerUseModel?: Choice; avatarModel?: Choice; compactionModel?: Choice; upkeepModel?: Choice };
export type PickerContext = {
  settings?: PickerDefaults;
  bot?: Selection & { id: string };
  chat?: Selection & { id: string; createdBy?: string; botIds?: string[]; projectChat?: boolean; topicChannel?: unknown; modelKept?: boolean };
  routineChat?: boolean;
  held?: { value?: Choice | null } | null;
  coordinator?: Choice;
};

/** What the target computer must support for each scope. The avatar model also needs Bot Studio's generated avatars. */
const requires: Partial<Record<PickerScope, readonly string[]>> = {
  routines: ["routine-models-v1"], routine: ["routine-models-v1"], subagents: ["subagent-models-v1"], compaction: ["compaction-models-v1"],
  upkeep: ["upkeep-v1"], backup: ["model-failover-v1"], botBackup: ["model-failover-v1"], message: ["project-chat-v1"],
  computerUse: ["computer-use-model-v1"], avatar: ["avatar-generation-v2", "generated-avatars-v1"],
};
/** Scopes only the computer's owner may change: team members never see them, even with manage rights. */
const ownerOnly: readonly PickerScope[] = ["upkeep", "computerUse", "avatar"];
export const supports = (access: PickerAccess, name: string) => !access.capabilities || access.capabilities.includes(name);

export function pickerScopes(entry: PickerScope, access: PickerAccess, { chat, bot, held }: PickerContext): PickerScope[] {
  if (requires[entry]?.some((name) => !supports(access, name))) return [];
  if (entry === "routine") return held && access.routine ? [entry] : [];
  if (entry === "message") return held && bot && access.chat ? [entry] : [];
  if (!access.manage || (ownerOnly.includes(entry) && access.member)) return [];
  if ((entry === "bot" || entry === "botBackup") && !bot) return [];
  if (entry !== "chat") return [entry];
  if (!chat || chat.projectChat || (access.member && (!access.memberId || chat.createdBy !== access.memberId))) return [];
  // A chat's sheet edits that chat alone. Its bot's default is in Edit bot and the global one in Settings.
  return ["chat"];
}

export function routerAllowed(scope: PickerScope, access: PickerAccess) {
  if (!supports(access, "model-router-v1")) return false;
  if (["chat", "bot", "message", "routine"].includes(scope)) return true;
  return !access.member && ["global", "routines", "subagents"].includes(scope);
}

export function pickerTarget(scope: PickerScope, { settings, bot, chat, routineChat, held, coordinator }: PickerContext) {
  const routine = (scope === "routine" || (scope === "chat" && routineChat)) && settings?.routineModel;
  const parent = scope === "message" ? coordinator : undefined;
  const useBot = scope === "chat" || scope === "routine" || scope === "message";
  const values = {
    global: settings?.model, bot: bot?.model, chat: chat?.model, message: held?.value, routine: held?.value,
    routines: settings?.routineModel, subagents: settings?.subagentModel, computerUse: settings?.computerUseModel, avatar: settings?.avatarModel, compaction: settings?.compactionModel,
    upkeep: settings?.upkeepModel, backup: settings?.backupModel, botBackup: bot?.backupModel,
  };
  const channel = scope === "chat" && !!chat?.topicChannel;
  const source = useBot ? (parent ? "Project coordinator" : routine ? "Routines default" : bot?.model ? (channel ? "Lead's default" : "Bot default") : "Global default") : {
    global: "Global default", bot: "Global default", routines: "Each bot's default", subagents: "Parent chat's model",
    computerUse: "Current chat's model", avatar: "Automatic", compaction: "Chat model", upkeep: "Bot's low-cost model", backup: "No backup model", botBackup: "Same as Settings",
  }[scope];
  const inherited = useBot ? parent ?? (routine || bot?.model || settings?.model)
    : scope === "bot" ? settings?.model : scope === "botBackup" ? settings?.backupModel : undefined;
  return {
    scope, source, inherited, saved: values[scope] ?? null, channel,
    /** The chat's choice is one it kept when its bot's default changed, not one set for it. */
    kept: scope === "chat" && !!chat?.model && !!chat.modelKept,
    id: scope === "chat" ? chat?.id ?? null : scope === "bot" || scope === "botBackup" ? bot?.id ?? null : null,
    savedSpeed: scope === "chat" ? chat?.fastMode : scope === "bot" ? bot?.fastMode : scope === "global" ? settings?.fastMode : undefined,
    inheritedSpeed: (scope === "chat" ? bot?.fastMode : undefined) ?? (scope === "chat" || scope === "bot" ? settings?.fastMode : undefined) ?? "off",
  };
}
export type PickerTarget = ReturnType<typeof pickerTarget>;

/** What the sheet calls its target and its buttons, the same on both apps. */
export function pickerWords({ scope, source, channel, kept }: PickerTarget, botName?: string) {
  const bot = botName || "this bot";
  const place = channel ? "this channel" : "this chat";
  const title = scope === "chat" ? (channel ? "This channel" : "This chat") : scope === "bot" ? `${botName || "Bot"}\u2019s default` : scope === "botBackup" ? `${botName || "Bot"}\u2019s backup model` : scopeNames[scope];
  const apply = scope === "chat" ? "Apply to " + place : scope === "bot" ? "Apply to " + bot : scope === "global" ? "Apply everywhere" : "Apply";
  const own: Partial<Record<PickerScope, string>> = {
    chat: kept ? `Kept from before ${bot}\u2019s default changed` : "Set for " + place, bot: "Set for " + bot, global: "Used wherever a bot or chat has no model of its own",
  };
  const from: Record<string, string> = {
    "Bot default": `Inherited from ${bot}\u2019s default`, "Lead's default": `Inherited from the Lead, ${bot}`, "Global default": "Inherited from the global default",
    "Routines default": "Inherited from the routines default", "Project coordinator": "Inherited from the project coordinator",
  };
  // Every one of these removes the choice made here. None copies the value it goes back to.
  const clear = scope === "chat" || scope === "bot" || scope === "routine" || scope === "message"
    ? { "Bot default": "Use bot default", "Lead's default": "Use Lead\u2019s default", "Global default": "Use global default", "Routines default": "Use routines default", "Project coordinator": "Use the project coordinator's model" }[source] ?? "Use default"
    : { global: "", routines: "Use each bot's default", subagents: "Use the parent chat's model", computerUse: "Use the current chat's model", avatar: "Automatic",
      compaction: "Use the chat's model", upkeep: "Use the bot's low-cost model", backup: "No backup model", botBackup: "Use the Backup model in Settings" }[scope];
  return { title, apply, clear, own: own[scope] ?? "Set here", inherited: from[source] ?? source };
}

type Leveled = { id: string; name: string; provider?: string; source?: string; available: boolean; efforts: string[]; defaultEffort?: string };
const ROUTER = "botkins-router";

/**
 * The draft after picking a model while `effort` is in force. A level the new model lacks stays in the draft,
 * where validSelection refuses it, until the person picks a level the model has (levelIssue). Router levels and
 * reasoning levels are different scales, so neither carries over to the other.
 */
export function pickModel(m: Leveled, effort?: string, fromProvider?: string): Choice {
  const carries = !!effort && m.efforts.length > 0 && (m.efforts.includes(effort) || (m.provider !== ROUTER && fromProvider !== ROUTER));
  return { model: m.id, ...(m.provider && { provider: m.provider }), ...(m.source && { source: m.source }), ...(carries && { reasoningEffort: effort }) };
}

/** A level the model doesn't have, in words, with only the levels it does have. */
export function levelIssue(choice: Choice | null | undefined, model: Leveled | undefined, label: (effort: string) => string): string | undefined {
  const lost = choice?.reasoningEffort;
  if (!lost || !model?.available || model.efforts.includes(lost)) return;
  if (!model.efforts.length) return `${model.name} sets its own reasoning, so ${label(lost)} doesn\u2019t apply.`;
  const names = model.efforts.map(label);
  const list = names.length < 2 ? names.join("") : names.slice(0, -1).join(", ") + " or " + names.at(-1);
  return `${model.name} has no ${label(lost)} reasoning. Choose ${list}.`;
}

/** A refresh may withdraw a model, effort or Fast mode while its draft is open. */
export function validSelection(choice: Choice | null | undefined, speed: Speed | null | undefined,
  model?: { available: boolean; efforts: string[]; fastModes?: Partial<Record<"fast" | "ultrafast", string>> }) {
  if (speed && speed !== "off" && !model?.fastModes?.[speed]) return false;
  return !choice || (!!model?.available && (!choice.reasoningEffort || model.efforts.includes(choice.reasoningEffort)));
}

export function sameChoice(a?: Choice | null, b?: Choice | null) {
  return a?.model === b?.model && a?.provider === b?.provider && a?.source === b?.source && a?.reasoningEffort === b?.reasoningEffort;
}

export function pickerChange(target: PickerTarget, value: Choice | null, speed?: Speed | null) {
  const { scope, id, saved, savedSpeed } = target;
  if (scope === "global" && !value) return;
  if (["chat", "bot", "botBackup"].includes(scope) && !id) return;
  const changeSpeed = ["chat", "bot", "global"].includes(scope) && speed !== undefined && speed !== (savedSpeed ?? null);
  if (!changeSpeed && sameChoice(value, saved)) return;
  return { scope, id, value, ...(changeSpeed && { fastMode: speed }) };
}

export const favoriteKey = (host: string, m: { id: string; provider?: string; source?: string }) => JSON.stringify([host, m.provider, m.id, m.source]);

/* ---------------------------------------------------- the list: providers, older models, quick picks */

/** The filter that shows the quick picks: starred models, then recent ones. */
export const QUICK = "*";

/** Each provider with a model here, once, in the catalog's order: the filters over the list. */
export function pickerFilters(models: readonly { provider?: string; providerName?: string }[], nameOf: (provider: string) => string) {
  const out: { provider: string; name: string }[] = [];
  for (const m of models) {
    const provider = m.provider ?? "";
    // The chips are short: "Copilot", not "GitHub Copilot".
    if (!out.some((entry) => entry.provider === provider)) out.push({ provider, name: (m.providerName ?? nameOf(provider)).replace(/^GitHub (?=Copilot)/, "") });
  }
  return out;
}

/**
 * A model's line and version, read from its id: "claude-opus-5-6" is 5.6 of "claude-opus", and
 * "gpt-6.2-sol" is 6.2 of "gpt-sol". Date stamps and preview marks say nothing about either.
 */
export function modelLine(id: string): { line: string; version: number[] } {
  const text = id.toLowerCase().replace(/^.*\//, "").replace(/\[[^\]]*\]$/, "")
    .replace(/[-_@]20\d\d-?\d\d-?\d\d(?=$|[-_:])/g, "")
    .replace(/[-_](preview|experimental|exp|latest)(?:[-_]\d\d(?:-?\d\d)?)?(?=$|[-_:])/g, "")
    .replace(/[-_](?:\d{4}|0\d\d)(?=$|[-_:])/g, "");
  const line: string[] = [], version: number[] = [];
  for (const part of text.split(/[-_:\s]+/)) {
    // "5", "5.6" and "4o" are versions; so is the number stuck to a name, as in "o3", "k2" or "qwen3".
    const found = /^([a-z]*?)(\d{1,2}(?:\.\d+)*)(o?)$/.exec(part);
    if (!found) line.push(part);
    else {
      if (found[1] && found[1] !== "v") line.push(found[1]);
      version.push(...found[2].split(".").map(Number));
    }
  }
  return { line: line.join("-"), version };
}

function newer(a: number[], b: number[]) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}

/**
 * The models a newer one has replaced: same provider, same line, lower version. Only a model this
 * account is known to have replaces another: not one that is unavailable or an unverified listing.
 */
export function olderModels<M extends { id: string; resolvedModel?: string; provider?: string; available: boolean; supplemental?: boolean }>(models: readonly M[]): Set<M> {
  const read = models.map((model) => {
    // A family alias ("opus") stands for the model the catalog says it does.
    const { line, version } = modelLine(model.resolvedModel ?? model.id);
    return { model, key: (model.provider ?? "") + "\n" + line, version };
  });
  const newest = new Map<string, number[]>();
  for (const { model, key, version } of read) {
    if (model.available && !model.supplemental && version.length && newer(version, newest.get(key) ?? []) > 0) newest.set(key, version);
  }
  return new Set(read.filter(({ key, version }) => version.length && newer(newest.get(key) ?? [], version) > 0).map(({ model }) => model));
}

export const olderLabel = (count: number) => `Show ${count} older ${count === 1 ? "model" : "models"}`;

/** What this device remembers of the models it has set, by favoriteKey: when, and at which level. */
export type ModelPicks = Record<string, { at: number; effort?: string }>;
const RECENT = 5, KEPT = 60;

export function rememberPick(picks: ModelPicks | undefined, key: string, effort: string | undefined, at: number): ModelPicks {
  const next = Object.entries({ ...picks, [key]: { at, ...(effort && { effort }) } });
  return Object.fromEntries(next.sort(([, a], [, b]) => b.at - a.at).slice(0, KEPT));
}

/** Saved picks, without whatever isn't one. */
export function cleanPicks(value: unknown): ModelPicks {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as ModelPicks).filter(([key, pick]) =>
    key.length <= 1024 && Number.isFinite(pick?.at) && (pick.effort === undefined || (typeof pick.effort === "string" && pick.effort.length <= 40))).slice(0, KEPT));
}

/** Starred models, then the last ones set here, each with its last level. Only models that can be chosen. */
export function quickPicks<M extends { id: string; provider?: string; source?: string; available: boolean; efforts: string[] }>(
  models: readonly M[], favorites: readonly string[], picks: ModelPicks | undefined, host: string,
): { model: M; effort?: string }[] {
  const rows = models.filter((m) => m.available).map((model) => {
    const key = favoriteKey(host, model);
    return { model, starred: favorites.includes(key), pick: picks?.[key] };
  });
  const latest = (a: (typeof rows)[number], b: (typeof rows)[number]) => (b.pick?.at ?? 0) - (a.pick?.at ?? 0);
  return [...rows.filter((r) => r.starred).sort(latest), ...rows.filter((r) => !r.starred && r.pick).sort(latest).slice(0, RECENT)]
    .map(({ model, pick }) => ({ model, ...(pick?.effort && model.efforts.includes(pick.effort) && { effort: pick.effort }) }));
}

/* ---------------------------------------------------------------- the card over the list */

/** "Claude Max · 60% left": who serves the model, the plan, and what is left of it when the provider says. */
export function planLine(name: string, plan?: string, left?: number, billedByUse?: boolean) {
  const who = !plan ? name : plan.toLowerCase().startsWith(name.toLowerCase()) ? plan : `${name} ${plan}`;
  if (left !== undefined) return `${who} · ${Math.round(left * 10) / 10}% left`;
  return billedByUse ? `${who} · billed by use` : who;
}

/** Where the level on show comes from, in a few words. */
export function levelFrom({ scope, source, channel, inherited }: PickerTarget, botName: string | undefined, choice: Choice | null | undefined) {
  const own = `${botName || "Bot"}\u2019s default`;
  if (choice) {
    if (!choice.reasoningEffort) return "Model default";
    return scope === "chat" ? (channel ? "This channel" : "This chat") : scope === "bot" ? own : scope === "global" ? "Global default" : "Set here";
  }
  if (!inherited?.reasoningEffort) return "Model default";
  return source === "Bot default" ? own : source === "Lead's default" ? `${botName || "Lead"}\u2019s default` : source;
}
