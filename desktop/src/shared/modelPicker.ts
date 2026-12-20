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
  chat?: Selection & { id: string; createdBy?: string; botIds?: string[]; projectChat?: boolean };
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
  return bot && (chat.botIds?.length ?? 0) < 2 ? ["chat", "bot", "global"] : ["chat", "global"];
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
  const source = useBot ? (parent ? "Project coordinator" : routine ? "Routines default" : bot?.model ? "Bot default" : "Global default") : {
    global: "Global default", bot: "Global default", routines: "Each bot's default", subagents: "Parent chat's model",
    computerUse: "Current chat's model", avatar: "Automatic", compaction: "Chat model", upkeep: "Bot's cheap model", backup: "No backup model", botBackup: "Global backup",
  }[scope];
  const inherited = useBot ? parent ?? (routine || bot?.model || settings?.model)
    : scope === "bot" ? settings?.model : scope === "botBackup" ? settings?.backupModel : undefined;
  return {
    scope, source, inherited, saved: values[scope] ?? null,
    id: scope === "chat" ? chat?.id ?? null : scope === "bot" || scope === "botBackup" ? bot?.id ?? null : null,
    savedSpeed: scope === "chat" ? chat?.fastMode : scope === "bot" ? bot?.fastMode : scope === "global" ? settings?.fastMode : undefined,
    inheritedSpeed: (scope === "chat" ? bot?.fastMode : undefined) ?? (scope === "chat" || scope === "bot" ? settings?.fastMode : undefined) ?? "off",
  };
}
export type PickerTarget = ReturnType<typeof pickerTarget>;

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
