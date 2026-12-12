const RECORD_TYPES = [
  { id: "calendar", label: "Calendar" },
  { id: "task", label: "Tasks" },
  { id: "order", label: "Orders" },
  { id: "billing", label: "Billing" },
  { id: "home", label: "Smart home" },
  { id: "travel", label: "Travel" },
  { id: "issue", label: "Issues" },
] as const;

export type SourceRecordType = (typeof RECORD_TYPES)[number]["id"];
export type SourceTrust = { mode: "auto" | "lead" | "primary"; types: SourceRecordType[] };
export const TRUST_OPTIONS: { value: SourceTrust["mode"]; label: string }[] = [
  { value: "auto", label: "Auto" },
  { value: "lead", label: "Lead only" },
  { value: "primary", label: "Primary" },
];

export function sourceTrust(types?: SourceRecordType[] | null): SourceTrust {
  return { mode: types == null ? "auto" : types.length ? "primary" : "lead", types: types ?? [] };
}

/** An unfinished Primary choice is not an instruction to save Lead only. */
export function recordTypesFor({ mode, types }: SourceTrust): SourceRecordType[] | null | undefined {
  if (mode === "auto") return null;
  if (mode === "lead") return [];
  return types.length ? types : undefined;
}

export function toggleRecordType(types: SourceRecordType[], target: SourceRecordType | "all", on: boolean) {
  return RECORD_TYPES.map(({ id }) => id).filter((id) => (target === "all" || id === target ? on : types.includes(id)));
}

export function connectionTrust(mode: SourceTrust["mode"]) {
  return mode === "auto" ? null : toggleRecordType([], "all", mode === "primary");
}

export function primaryChoices(types: SourceRecordType[]) {
  return [
    { id: "all" as const, label: "All record types", checked: types.length === RECORD_TYPES.length },
    ...RECORD_TYPES.map(({ id, label }) => ({ id, label, checked: types.includes(id) })),
  ];
}

export function trustHint({ mode, types }: SourceTrust) {
  if (mode === "auto") return "The upkeep model decides whether this source can confirm an alert.";
  if (mode === "lead") return "This source can suggest what to check, but can't confirm an alert.";
  if (!types.length) return "Choose at least one record type to trust this source as primary.";
  return "This source can confirm alerts for the selected types. Other types are leads only.";
}

export function trustSummary(types?: SourceRecordType[] | null) {
  if (types == null) return "Auto: upkeep model decides";
  if (!types.length) return "Lead only";
  if (types.length === RECORD_TYPES.length) return "Primary for all types";
  return "Primary for " + types.map((id) => RECORD_TYPES.find((t) => t.id === id)?.label ?? id).join(", ");
}
