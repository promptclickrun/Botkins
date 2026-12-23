// Both clients edit the stored override, never a copy of the effective model.
export const scopeNames = {
  chat: "This chat", bot: "Bot default", global: "Global default", message: "Next message", routine: "This routine",
  routines: "Routines default", subagents: "Subagents default", computerUse: "Computer use default", avatar: "Avatar generation", compaction: "Compaction", upkeep: "Upkeep",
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
    global: "Global default", bot: "Team default", routines: "Each bot's default", subagents: "Parent chat's model",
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
  const title = scope === "chat" ? (channel ? "This channel" : "This chat") : scope === "bot" ? `${botName || "Bot"}\u2019s default` : scopeNames[scope];
  const apply = scope === "chat" ? "Apply to " + place : scope === "bot" ? "Apply to " + bot : scope === "global" ? "Apply everywhere" : "Apply";
  const own: Partial<Record<PickerScope, string>> = {
    chat: kept ? `Kept from before ${bot}\u2019s default changed` : "Set for " + place, bot: "Set for " + bot, global: "Used wherever a bot or chat has no model of its own",
  };
  const from: Record<string, string> = {
    "Bot default": `Inherited from ${bot}\u2019s default`, "Lead's default": `Inherited from the Lead, ${bot}`, "Global default": "Inherited from the global default", "Team default": "Team default",
    "Routines default": "Inherited from the routines default", "Project coordinator": "Inherited from the project coordinator",
  };
  // Every one of these removes the choice made here. None copies the value it goes back to.
  const clear = scope === "chat" || scope === "bot" || scope === "routine" || scope === "message"
    ? { "Bot default": "Use bot default", "Lead's default": "Use Lead\u2019s default", "Global default": "Use global default", "Team default": "Use the team default", "Routines default": "Use routines default", "Project coordinator": "Use the project coordinator's model" }[source] ?? "Use default"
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
