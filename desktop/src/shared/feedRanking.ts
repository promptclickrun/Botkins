// Deterministic Feed & Idea ranking shared between desktop and mobile.
// Within the trailing 3 days (72h): unseen, action-needed, and near-term deadlines rise;
// past-deadline items sink below active recent items.
// Older than 3 days: strictly reverse-chronological by createdAt.

export const THREE_DAYS_MS = 72 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface RankableBoardItem {
  id: string;
  kind: "feed" | "idea" | "goal";
  status: string;
  createdAt: number;
  read?: boolean;
  category?: string;
  deadlineAt?: number;
  alert?: { runId: string; offer?: string; chosen?: "take" | "later" };
}

export interface RankOptions {
  now?: number;
  /** Snapshot of each item's initial read state for the current visit so marking read does not jump order. */
  readSnapshot?: ReadonlyMap<string, boolean>;
}

export function isActionNeeded(item: RankableBoardItem, now: number): boolean {
  if (item.alert?.offer && !item.alert?.chosen) return true;
  if (item.alert && !item.alert.chosen && item.kind === "feed") return true;
  if (item.kind === "idea" && item.status === "open") return true;
  if (typeof item.deadlineAt === "number" && Number.isFinite(item.deadlineAt) && item.deadlineAt >= now) return true;
  if (typeof item.category === "string" && /^alert$/i.test(item.category.trim())) return true;
  return false;
}

function deadlineUrgency(deadlineAt: number | undefined, now: number): number {
  if (typeof deadlineAt !== "number" || !Number.isFinite(deadlineAt)) return 0;
  const remaining = deadlineAt - now;
  if (remaining < 0) return -1;
  if (remaining <= 6 * HOUR_MS) return 50;
  if (remaining <= DAY_MS) return 38;
  if (remaining <= THREE_DAYS_MS) return 24;
  if (remaining <= 7 * DAY_MS) return 12;
  return 5;
}

function tierOf(item: RankableBoardItem, now: number): number {
  const age = now - item.createdAt;
  if (age > THREE_DAYS_MS) return -1;
  if (typeof item.deadlineAt === "number" && Number.isFinite(item.deadlineAt) && item.deadlineAt < now) {
    return 0;
  }
  return 1;
}

function usefulnessScore(item: RankableBoardItem, now: number, wasRead: boolean): number {
  let score = 0;
  if (!wasRead) score += 40;
  if (isActionNeeded(item, now)) score += 30;
  const urgency = deadlineUrgency(item.deadlineAt, now);
  if (urgency > 0) score += urgency;
  return score;
}

export function rankBoardItems<T extends RankableBoardItem>(items: readonly T[], opts: RankOptions = {}): T[] {
  const now = opts.now ?? Date.now();
  const snapshot = opts.readSnapshot;
  return [...items].sort((a, b) => {
    const tierA = tierOf(a, now);
    const tierB = tierOf(b, now);
    if (tierA !== tierB) return tierB - tierA;

    if (tierA === 1) {
      const readA = snapshot?.has(a.id) ? Boolean(snapshot.get(a.id)) : Boolean(a.read);
      const readB = snapshot?.has(b.id) ? Boolean(snapshot.get(b.id)) : Boolean(b.read);
      const scoreA = usefulnessScore(a, now, readA);
      const scoreB = usefulnessScore(b, now, readB);
      if (scoreA !== scoreB) return scoreB - scoreA;
      // Earlier upcoming deadline breaks ties among equal-scoring items with deadlines.
      const dlA = typeof a.deadlineAt === "number" && a.deadlineAt >= now ? a.deadlineAt : Infinity;
      const dlB = typeof b.deadlineAt === "number" && b.deadlineAt >= now ? b.deadlineAt : Infinity;
      if (dlA !== dlB) return dlA - dlB;
    }

    if (tierA === 0) {
      const dlA = a.deadlineAt ?? 0;
      const dlB = b.deadlineAt ?? 0;
      if (dlA !== dlB) return dlB - dlA;
    }

    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt;
    return a.id.localeCompare(b.id);
  });
}

export interface DeadlineLabel {
  label: string;
  tone: "overdue" | "soon" | "upcoming";
}

export function formatDeadlineLabel(deadlineAt: number | undefined, now = Date.now()): DeadlineLabel | null {
  if (typeof deadlineAt !== "number" || !Number.isFinite(deadlineAt)) return null;
  const diff = deadlineAt - now;
  if (diff < 0) {
    const past = Math.abs(diff);
    if (past < HOUR_MS) return { label: "Past due", tone: "overdue" };
    if (past < DAY_MS) return { label: `Past due ${Math.floor(past / HOUR_MS)}h`, tone: "overdue" };
    return { label: `Past due ${Math.floor(past / DAY_MS)}d`, tone: "overdue" };
  }
  if (diff < HOUR_MS) return { label: "Due in <1h", tone: "soon" };
  if (diff < DAY_MS) return { label: `Due in ${Math.ceil(diff / HOUR_MS)}h`, tone: "soon" };
  if (diff <= THREE_DAYS_MS) return { label: `Due in ${Math.ceil(diff / DAY_MS)}d`, tone: "soon" };
  const dateStr = new Date(deadlineAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return { label: `Due ${dateStr}`, tone: "upcoming" };
}
