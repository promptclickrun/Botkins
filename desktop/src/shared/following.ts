// Goals > Following up, shared by the desktop and the phone: the same rows, words and
// commands on both. Self-contained (desktop/AGENTS.md "Code shared with the phone").
import type {
  FollowingPart, FollowingRow, ImprovementCommand, ImprovementMutationResult, MatterEvent,
} from "./improvement";

export const FOLLOWING_CAP = "continuous-improvement-v1";
export const FOLLOWING_EMPTY = "Nothing to follow up on. Use Track this on a message, or ask an agent to follow up.";

type Named = { id: string; name: string };
type ChatRef = { id: string; title?: string };
export type FollowingView = {
  matterId: string;
  revision: number;
  /** What is being followed up. */
  what: string;
  /** Which agent is following up. */
  who: string;
  botId: string;
  /** What happens next. */
  next: string;
  /** When it happens next. */
  when: string;
  nextCheckAt: number;
  state: string;
  tone: "neutral" | "warning" | "accent";
  goalId?: string;
  goalTitle?: string;
};

const DAY = 86_400_000;
const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
const clock = (d: Date) => d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

/** "Today 3:00 PM", "Tomorrow 9:00 AM", "Mon, Dec 21", or "Due now" once it has passed. */
export function whenLabel(at: number, now: number): string {
  if (at <= now) return "Due now";
  const d = new Date(at);
  if (sameDay(d, new Date(now))) return "Today " + clock(d);
  if (sameDay(d, new Date(now + DAY))) return "Tomorrow " + clock(d);
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
}

/** A failed source shows the check as pending, never as resolved. */
export function stateLabel(row: Pick<FollowingRow, "state" | "checkPending">): { label: string; tone: FollowingView["tone"] } {
  if (row.checkPending) return { label: "Check pending", tone: "warning" };
  if (row.state === "snoozed") return { label: "Snoozed", tone: "neutral" };
  if (row.state === "pending") return { label: "Due", tone: "accent" };
  return { label: "Waiting", tone: "neutral" };
}

/** The rows a person sees, soonest first. A row whose handle or stop is still on its way is already gone. */
export function followingView(
  part: FollowingPart | undefined,
  { bots, goals = [], now, hidden = new Set<string>() }: { bots: Named[]; goals?: { id: string; title: string }[]; now: number; hidden?: Set<string> },
): FollowingView[] {
  if (!part || part.version !== 1 || !Array.isArray(part.following)) return [];
  return part.following
    .filter((row) => !hidden.has(row.matterId))
    .map((row) => {
      const { label, tone } = stateLabel(row);
      const goal = row.goalId ? goals.find((g) => g.id === row.goalId) : undefined;
      return {
        matterId: row.matterId, revision: row.revision, what: row.title, botId: row.botId,
        who: bots.find((b) => b.id === row.botId)?.name ?? "An agent",
        next: row.next, when: whenLabel(row.nextCheckAt, now), nextCheckAt: row.nextCheckAt, state: label, tone,
        ...(row.goalId && { goalId: row.goalId }), ...(goal && { goalTitle: goal.title }),
      };
    })
    .sort((a, b) => a.nextCheckAt - b.nextCheckAt || (a.matterId < b.matterId ? -1 : 1));
}

const at = (now: number, days: number, hour: number) => {
  const d = new Date(now + days * DAY);
  d.setHours(hour, 0, 0, 0);
  return d.getTime();
};
/** The same three snooze choices on both clients. */
export function snoozeChoices(now: number): { id: string; label: string; at: number }[] {
  const nextMonday = (8 - new Date(now).getDay()) % 7 || 7;
  return [
    { id: "later", label: "Later today", at: now + 3 * 3_600_000 },
    { id: "tomorrow", label: "Tomorrow morning", at: at(now, 1, 9) },
    { id: "week", label: "Next week", at: at(now, nextMonday, 9) },
  ];
}

export type FollowingChange =
  | { type: "snooze"; nextCheckAt: number }
  | { type: "handle" | "stop" }
  | { type: "linkGoal"; goalId: string | null };

const newKey = () => "fu-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);

/** One intent with its own key and the revision the person saw. Retry it exactly; never rebuild it. */
export function followingCommand(part: FollowingPart, row: Pick<FollowingRow, "matterId" | "revision">, change: FollowingChange, key = newKey()): ImprovementCommand {
  return { version: 1, hostId: part.hostId, idempotencyKey: key, expectedRevision: row.revision, matterId: row.matterId, ...change } as ImprovementCommand;
}

/** "Track this" on a message: one private row for that message, checked tomorrow morning by default. */
export function trackCommand(
  part: FollowingPart,
  { botId, chatId, messageId, text, now }: { botId: string; chatId: string; messageId?: string; text: string; now: number },
  key = newKey(),
): ImprovementCommand {
  const first = text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  const title = (first.length > 80 ? first.slice(0, 79).trimEnd() + "…" : first) || "Follow up on this message";
  return {
    version: 1, hostId: part.hostId, idempotencyKey: key, expectedRevision: 0, type: "track", botId,
    sourceId: "chat:" + chatId + (messageId ? ":" + messageId : ""), title, next: "Check back on this", nextCheckAt: at(now, 1, 9),
  };
}

/** Plain words for a refusal or conflict. */
export function followingError(result: ImprovementMutationResult): string | null {
  if (result.status === "applied") return null;
  if (result.status === "conflict") {
    return result.reason === "terminal" ? "This follow-up already ended." : "This changed on another device. Look again and retry.";
  }
  if (result.status === "unsupported") return "Update Botkins on this computer to use Following up.";
  if (result.status === "unsynced") return "Wait for this device to finish syncing.";
  if (result.status === "not-found") return "That follow-up or goal is no longer available.";
  return "Only the owner can change Following up.";
}

/**
 * Changes waiting to reach the computer. A change that could not be sent (offline, the
 * connection dropped) stays here and is sent again with the same key, so the computer applies it
 * once. A handled or stopped row is hidden meanwhile.
 */
export class FollowingOutbox {
  pending = new Map<string, ImprovementCommand>();
  /** How often each change was tried. After three tries it is dropped, so a refused change is not retried for ever. */
  tries = new Map<string, number>();

  hidden(): Set<string> {
    const out = new Set<string>();
    for (const cmd of this.pending.values()) if ((cmd.type === "handle" || cmd.type === "stop") && "matterId" in cmd) out.add(cmd.matterId);
    return out;
  }

  async send(call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>, cmd: ImprovementCommand): Promise<ImprovementMutationResult | null> {
    this.pending.set(cmd.idempotencyKey, cmd);
    try {
      const result = await call(cmd);
      this.#done(cmd);
      return result;
    } catch {
      this.#failed(cmd);
      return null; // Kept for flush().
    }
  }

  #done(cmd: ImprovementCommand) {
    this.pending.delete(cmd.idempotencyKey);
    this.tries.delete(cmd.idempotencyKey);
  }

  #failed(cmd: ImprovementCommand) {
    const tries = (this.tries.get(cmd.idempotencyKey) ?? 0) + 1;
    if (tries >= 3) this.#done(cmd);
    else this.tries.set(cmd.idempotencyKey, tries);
  }

  /** Sends every waiting change again, oldest first, exactly as it was. */
  async flush(call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>): Promise<ImprovementMutationResult[]> {
    const results: ImprovementMutationResult[] = [];
    for (const cmd of [...this.pending.values()]) {
      try {
        results.push(await call(cmd));
        this.#done(cmd);
      } catch {
        this.#failed(cmd);
        break;
      }
    }
    return results;
  }
}

/** The source of a row, for its detail: the chat it came from when there is one. */
export function sourceLabel(sourceId: string, chats: ChatRef[]): { label: string; chatId?: string } {
  const [kind, chatId] = sourceId.split(":");
  if (kind === "chat" && chatId) {
    const chat = chats.find((c) => c.id === chatId);
    return { label: chat?.title ? "Chat: " + chat.title : "A chat", chatId };
  }
  return { label: "From " + (kind || "a source") };
}

/** One line of a row's history. */
export function eventLabel(event: MatterEvent, { bots, goals = [], now }: { bots: Named[]; goals?: { id: string; title: string }[]; now: number }): string {
  const bot = event.botId ? bots.find((b) => b.id === event.botId)?.name ?? "an agent" : "";
  const until = event.nextCheckAt ? whenLabel(event.nextCheckAt, now) : "";
  switch (event.kind) {
    case "tracked": return "You asked " + (bot || "an agent") + " to track this";
    case "committed": return (bot || "An agent") + " committed to follow up";
    case "reopened": return "Tracked again";
    case "snoozed": return until ? "Snoozed until " + until : "Snoozed";
    case "handled": return "Marked handled";
    case "stopped": return "Stopped tracking";
    case "linked": return "Linked to " + (goals.find((g) => g.id === event.goalId)?.title ?? "a goal");
    case "unlinked": return "Unlinked from its goal";
    case "reassigned": return "Now followed up by " + (bot || "another agent");
  }
}
