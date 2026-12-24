export type SourceRecordType = string;
export type SourceTrust = { mode: "auto" | "caution" | "guide"; types: string[] };
export const TRUST_OPTIONS: { value: SourceTrust["mode"]; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "caution", label: "Use caution" },
  { value: "guide", label: "Add hints" },
];

export function sourceTrust(types?: SourceRecordType[] | null): SourceTrust {
  return { mode: types == null ? "auto" : types.length ? "guide" : "caution", types: types ?? [] };
}

export function recordTypesFor({ mode, types }: SourceTrust): SourceRecordType[] | null | undefined {
  if (mode === "auto") return null;
  if (mode === "caution") return [];
  const labels = types.map(s => s.trim()).filter(Boolean);
  return labels.length ? labels : undefined;
}

export function connectionTrust(mode: SourceTrust["mode"]) {
  return mode === "auto" ? null : [];
}

export function trustHint({ mode }: SourceTrust) {
  if (mode === "auto") return "Your bot weighs each finding in context.";
  if (mode === "caution") return "Ask your bot to double-check this source. Access stays the same.";
  return "Describe what this source is useful for. Separate hints with commas. This doesn't change access.";
}

export function trustSummary(types?: SourceRecordType[] | null) {
  return types?.length ? types.join(", ") : trustHint(sourceTrust(types));
}

/** The settings a source has, in the same words on the computer and the phone. */
export const SOURCE_TRUST_LABEL = "How bots treat this source";
export const BACKGROUND_SYNC_HELP = "Bots can read this on their own, in flows and upkeep. Off: only in your chats.";
