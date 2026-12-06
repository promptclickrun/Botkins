import type { Actor, TaskLikeForRoles } from "./task-roles.mjs";

export declare const TASK_FACTORY_CAPABILITY: "task-factory-v1";
export declare const STUCK_AFTER_MS: number;
export declare const CYCLE_WINDOW_MS: number;
export declare const THROUGHPUT_WINDOW_MS: number;
export declare const MAX_SAVED_FILTERS: number;
export declare const MAX_FILTER_NAME: number;
export declare const NO_LANE: "__none";

export type FilterActor = "me" | "none" | `bot:${string}` | `person:${string}`;
export type TaskFilter = {
  project?: string;
  epic?: string;
  assignee?: FilterActor;
  reviewer?: FilterActor;
  stages?: string[];
  priorities?: ("low" | "normal" | "high" | "urgent")[];
  stuck?: boolean;
  blocked?: boolean;
};
export type SavedTaskFilter = { id: string; name: string; filter: TaskFilter; builtin?: boolean };
export declare const BUILTIN_TASK_FILTERS: readonly SavedTaskFilter[];

type FactoryTask = TaskLikeForRoles & { status: string; updatedAt: number; priority?: string; stageId?: string; stageHistory?: { stageId: string; name: string; enteredAt: number; exitedAt?: number }[]; gate?: { stageId: string; kind: string; waitingOn: Actor[]; since: number; reason?: string } };
export type StuckTask<T> = { task: T; reason: "blocked" | "gate" | "idle"; forMs: number; stageName?: string };
export type StageCycle = { stageId: string; name: string; visits: number; medianMs: number; averageMs: number };
export type FactoryStats<T> = { open: number; throughput: { done: number; previous: number; windowMs: number }; stages: StageCycle[]; leadMedianMs: number | null; stuck: StuckTask<T>[] };

export declare function doneAt(task: FactoryTask): number | null;
export declare function currentVisit(task: FactoryTask): { stageId: string; name: string; enteredAt: number; exitedAt?: number } | null;
export declare function stuckOf<T extends FactoryTask>(task: T, opts?: { now?: number; stuckMs?: number }): StuckTask<T> | null;
export declare function factoryStats<T extends FactoryTask>(tasks: readonly T[], opts?: { now?: number; stuckMs?: number; cycleWindowMs?: number; throughputWindowMs?: number; stageOrder?: readonly { id: string; name: string }[] }): FactoryStats<T>;
export declare function cleanTaskFilter(raw: unknown): TaskFilter;
export declare function cleanSavedFilters(raw: unknown): SavedTaskFilter[];
export declare function taskFiltersField(value: unknown): SavedTaskFilter[];
export declare function matchesTaskFilter(task: FactoryTask, filter: TaskFilter, ctx?: { me?: string; now?: number; stuckMs?: number; reviewersOf?: (task: FactoryTask) => Actor[] }): boolean;
export type WaitReason = "review" | "approval" | "bring_in" | "assigned" | "blocked";
export declare function waitReason(task: FactoryTask, personId: string, opts?: object): WaitReason | null;
export declare function inboxWaits(tasks: readonly FactoryTask[], people: readonly string[], opts?: { optsFor?: (task: FactoryTask) => object }): { key: string; taskId: string; person: string; reason: WaitReason }[];
export declare function waitTitle(reason: WaitReason): string;
