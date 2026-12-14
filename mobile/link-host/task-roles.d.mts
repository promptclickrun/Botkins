export declare const TASK_ROLES_CAPABILITY: "task-roles-v1";
export declare const TASK_INTERJECT_CAPABILITY: "task-interject-v1";
export declare const TASK_UPDATE_KINDS: readonly ["update", "correction", "details", "priority", "title", "attachments", "target_date", "reviewers", "gate", "send_back"];
export declare const MAX_TASK_UPDATE_CHARS: 4000;
export declare const ACTOR_KINDS: readonly ["bot", "person", "external"];
export declare const REVIEW_RULES: readonly ["all", "any"];

export type ActorKind = "bot" | "person" | "external";
export type Actor = { kind: ActorKind; id: string };
export type TaskReviewRule = "all" | "any";
export type TaskReviewDecision = {
  decision: "approved" | "changes_requested";
  note?: string;
  at: number;
  byName?: string;
};

export type TaskLikeForRoles = {
  id?: string;
  kind?: "task" | "epic";
  status?: string;
  botId?: string | null;
  createdBy?: string;
  createdByPerson?: string;
  review?: string;
  orchestratorBotId?: string;
  reviewerBotId?: string;
  assignee?: Actor | null;
  orchestrator?: Actor | null;
  reviewers?: Actor[];
  reviewRule?: TaskReviewRule;
  reviewDecisions?: Record<string, TaskReviewDecision>;
};

export declare function normalizeActor(value: unknown, opts?: { strict?: boolean; label?: string }): Actor | null;
export declare function actorKey(actor: unknown): string;
export declare function sameActor(a: unknown, b: unknown): boolean;
export declare function normalizeActorList(list: unknown, opts?: { strict?: boolean; max?: number; label?: string }): Actor[] | undefined;
export declare function defaultPersonId(task: TaskLikeForRoles | null | undefined, opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null }): string;
export declare function taskAssignee(task: TaskLikeForRoles | null | undefined): Actor | null;
export declare function taskOrchestrator(task: TaskLikeForRoles | null | undefined): Actor | null;
export declare function taskReviewers(task: TaskLikeForRoles | null | undefined, opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null; isBot?: ((id: string) => boolean) | null }): Actor[];
export declare function taskReviewRule(task: TaskLikeForRoles | null | undefined): TaskReviewRule;
export declare function evaluateReviewState(
  task: TaskLikeForRoles | null | undefined,
  opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null; isBot?: ((id: string) => boolean) | null },
): {
  outcome: "approved" | "changes_requested" | "pending";
  rule: TaskReviewRule;
  reviewers: Actor[];
  approved: Actor[];
  rejected: Actor[];
  pending: Actor[];
};
export declare function isAssignedToPerson(task: TaskLikeForRoles | null | undefined, personId: string): boolean;
export declare function isReviewerPerson(task: TaskLikeForRoles | null | undefined, personId: string, opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null; isBot?: ((id: string) => boolean) | null }): boolean;
export declare function isOrchestratorPerson(task: TaskLikeForRoles | null | undefined, personId: string): boolean;
export declare function memberCanAccessTask(task: TaskLikeForRoles | null | undefined, memberId: string, opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null; isBot?: ((id: string) => boolean) | null }): boolean;
export declare function memberCanInterjectTask(task: TaskLikeForRoles | null | undefined, memberId: string, opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null; isBot?: ((id: string) => boolean) | null }): boolean;
export declare function taskNeedsSpecificPerson(task: TaskLikeForRoles | null | undefined, personId?: string, opts?: { epic?: TaskLikeForRoles | null; project?: { createdBy?: string } | null; isBot?: ((id: string) => boolean) | null }): boolean;
export declare function taskShortKey(task: { id?: string; kind?: string } | null | undefined): string;
