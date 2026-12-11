// Types for proactive-words.mjs and proactive-rules.mjs, for the two apps' screens.
export const PROACTIVE_TEAM: "proactive-team-v1";
export const PROACTIVE_TRACES: "proactive-traces-v1";
export const BACKGROUND_SYNC: "background-sync-v1";
export type SourceRecordType = "calendar" | "task" | "order" | "billing" | "home" | "travel" | "issue";
export const SOURCE_RECORD_TYPES: SourceRecordType[];
export const SOURCE_RECORD_TYPE_LABELS: Record<SourceRecordType, string>;
export const COVERAGE_GAP_MESSAGES: Record<SourceRecordType, string>;

export type WizardStep = "people" | "notify" | "matters" | "often";
export const WIZARD_STEPS: WizardStep[];
export const WIZARD: {
  title: Record<WizardStep, (bot: string) => string>;
  note: Record<WizardStep, string>;
  rules: string;
  rulesPlaceholder: string;
  lookAround: string;
  lookAroundNote: string;
  every: string;
  cap: string;
  setUp: string;
  next: string;
  back: string;
  finish: string;
  needsOne: string;
  waiting: string;
};
export const PREFERENCES_TITLE: string;
export const PREFERENCES_HELP: string;
export const ALERT: { take: string; later: string; taken: string; held: string; why: string; whyHide: string; whyEmpty: string };
export const TRACE_REASON: Record<"signals" | "sweep" | "check" | "context" | "review", string>;
export const TRACE_OUTCOME: Record<"alerted" | "silent" | "silenced" | "held" | "deferred" | "failed", string>;
export const TRACE_FILTER_REASON: Record<string, string>;

/** One person's entry: their own check, and whether they are notified of an alert. */
export type ProactivePerson = { on: boolean; notify: boolean };
/** Who is looking: "owner" or a member's id, and whether their role manages the bot. */
export type ProactiveViewer = { id: string; name?: string; manages: boolean };
export type WizardPerson = { id: string; name: string; you: boolean };
export type WizardDraft = {
  people: Record<string, ProactivePerson>;
  watch: string[];
  instructions: string;
  sweepHours: number;
  every: number;
  maxPerDay: number;
};
export type WizardPatch = {
  setUp: true;
  enabled?: true;
  people: Record<string, ProactivePerson | null>;
  watch: string[];
  instructions: string;
  every: number;
  maxPerDay: number;
  sweepHours?: number;
};
type Entry = { setUp?: boolean; enabled?: boolean; pausedBy?: "owner"; people?: Record<string, ProactivePerson | undefined>; watch?: string[]; instructions?: string; sweepHours?: number; every?: number; maxPerDay?: number } | undefined;
type Team = { members?: { id: string; name: string; groupId?: string }[]; groups?: { id: string; roleId: string }[]; roles?: { id: string; perms?: Record<string, string[]>; bots?: "all" | string[] }[]; people?: { id: string; name: string }[] } | null | undefined;

export function wizardPeople(team: Team, botId: string, viewer: ProactiveViewer, ownerName?: string): WizardPerson[];
export function wizardStart(entry: Entry, viewer: ProactiveViewer, people: WizardPerson[]): WizardDraft;
export function wizardReady(draft: WizardDraft): boolean;
export function wizardPatch(draft: WizardDraft, entry: Entry, viewer: ProactiveViewer): WizardPatch;
export function proactiveStanding(part: { enabled?: boolean } | undefined, entry: Entry, viewerId: string): "setup" | "paused" | "off" | "out" | "mine-off" | "on";
export function personLine(person: ProactivePerson): string;
