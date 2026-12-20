// Type-only Link surface. Gate both calls and the optional improvement part on
// continuous-improvement-v1, a synced owner device and the selected hostId.
// The host schemas are checked against these types in test/fixtures/improvement-types.ts.
type Base = { version: 1; hostId: string };
type Owned = Base & { person: 'owner' };
export type LearningPolicy = Owned & {
  revision: number; consent: 'new' | 'skipped' | 'legacy' | 'yes' | 'no';
  hostOn: boolean; showUpdates: boolean; optedOut: string[];
};
export type FollowingRow = {
  matterId: string; revision: number; botId: string; title: string; next: string; nextCheckAt: number;
  state: 'pending' | 'waiting' | 'snoozed'; checkPending: boolean; projectionId: string; goalId?: string;
};
export type ImprovementPart = { version: 1; policy: LearningPolicy; following: FollowingRow[] };
/** What a host sends today: its own ID and the rows. `policy` joins at integration. */
export type FollowingPart = { version: 1; hostId: string; following: FollowingRow[]; policy?: LearningPolicy };
export type LearningReceipt = Owned & {
  botId: string; changeId: string; at: number; targetId: string; beforeRevision: number; afterRevision: number;
  status: 'applied' | 'undone'; summary: string; why: string; evidenceIds: string[];
  metrics?: { before: number; after: number; inputTokens: number; outputTokens: number };
} & (
  | { kind: 'correction' | 'inference'; target: 'preference' }
  | { kind: 'recovery'; target: 'strategy'; strategy: { operation: 'read'; verified: true; ref: string } }
);
export type MatterResolution = {
  resolutionId: string; matterId: string; deliveryId: string; sourceRevision: string; at: number;
  outcome: 'intentional' | 'handled' | 'corrected' | 'dismissed' | 'remind'; summary: string;
};
export type MatterEvent = {
  at: number;
  kind: 'tracked' | 'committed' | 'reopened' | 'snoozed' | 'handled' | 'stopped' | 'linked' | 'unlinked' | 'reassigned';
  botId?: string; nextCheckAt?: number; goalId?: string;
};
type Refusal = {
  version: 1; status: 'forbidden' | 'wrong-host' | 'unsynced' | 'unsupported' | 'invalid' | 'not-found';
};
export type ImprovementQuery = Base & ({ type: 'history'; botId: string } | { type: 'matter'; matterId: string });
export type ImprovementReadResult = Refusal | (Base & (
  | { type: 'history'; entries: LearningReceipt[] }
  | { type: 'matter'; matterId: string; revision: number; sourceId: string; sourceRevision: string; history: MatterResolution[]; events?: MatterEvent[] }
));

// Retry the exact same command after an interrupted write. On conflict, refresh
// the target before issuing a new intent with a fresh key. Never patch from a receipt.
export type ImprovementCommand = Base & { idempotencyKey: string; expectedRevision: number } & (
  | { type: 'setup'; botId: string; answer: 'yes' | 'no' | 'skipped' }
  | { type: 'consent'; answer: 'yes' | 'no' }
  | { type: 'updates'; showUpdates: boolean }
  | { type: 'agent'; botId: string; optedOut: boolean }
  | { type: 'undo'; changeId: string }
  | { type: 'track'; expectedRevision: 0; botId: string; sourceId: string; title: string; next: string; nextCheckAt: number }
  | { type: 'snooze'; matterId: string; nextCheckAt: number }
  | { type: 'handle' | 'stop'; matterId: string }
  | { type: 'reassign'; matterId: string; botId: string }
  | { type: 'linkGoal'; matterId: string; goalId: string | null }
);
export type ImprovementMutationResult = Refusal
  | (Base & { status: 'applied'; idempotencyKey: string; targetId: string; revision: number })
  | { version: 1; status: 'conflict'; currentRevision: number;
      reason: 'revision' | 'key-reuse' | 'setup-complete' | 'terminal' | 'stale-target' };
export type ImprovementCalls = {
  improvementRead(input: ImprovementQuery): ImprovementReadResult;
  improvementMutate(input: ImprovementCommand): ImprovementMutationResult;
};
