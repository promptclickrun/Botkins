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
  { botId, chatId, messageTime, text, now }: { botId: string; chatId: string; messageTime: number; text: string; now: number },
  key = newKey(),
): ImprovementCommand {
  const first = text.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  const title = (first.length > 80 ? first.slice(0, 79).trimEnd() + "…" : first) || "Follow up on this message";
  return {
    version: 1, hostId: part.hostId, idempotencyKey: key, expectedRevision: 0, type: "track", botId,
    sourceId: "chat:" + chatId + ":" + messageTime, title, next: "Check back on this", nextCheckAt: at(now, 1, 9),
  };
}

/** What Track this tells the person. A second Track this of a watched event is not an error. */
export function trackedLabel(result: ImprovementMutationResult | null): { text: string; ok: boolean } {
  if (!result) return { text: "Saved here. Tracking starts when the computer is back.", ok: true };
  if (result.status === "applied") return { text: "Tracking in Goals › Following up", ok: true };
  if (result.status === "conflict" && result.reason === "revision") return { text: "Already in Goals › Following up", ok: true };
  if (result.status === "not-found") return { text: "Only a message in your own private chat can be tracked.", ok: false };
  return { text: followingError(result) ?? "Not tracked.", ok: false };
}

/** Plain words for a refusal or conflict. */
export function followingError(result: ImprovementMutationResult): string | null {
  if (result.status === "applied") return null;
  if (result.status === "conflict") {
    if (result.reason === "terminal") return "This follow-up already ended.";
    return "This changed on another device. Look again and retry.";
  }
  if (result.status === "unsupported") return "Update Botkins on this computer to use Following up.";
  if (result.status === "unsynced") return "Wait for this device to finish syncing.";
  if (result.status === "not-found") return "That follow-up or goal is no longer available.";
  return "Only the owner can change Following up.";
}

/** Where a device keeps changes that have not reached their computer yet. */
export type OutboxStore = { load(): Promise<string | null> | string | null; save(text: string): Promise<void> | void };
export type PendingChange = {
  hostId: string;
  cmd: ImprovementCommand;
  /** Times it could not be sent. It stays until its computer answers or the person discards it. */
  tries: number;
  lastError?: string;
};
const OUTBOX_VERSION = 1;

/**
 * Changes waiting to reach their computer, kept on the device across restarts. Each is tied to
 * the one host it was made for and is only ever sent there, with its own key, so the computer
 * applies it once. A change leaves only when its computer answers (applied, conflict or refusal,
 * which the caller shows) or the person discards it: never silently. A handled or stopped row
 * is hidden meanwhile.
 */
export class FollowingOutbox {
  entries: PendingChange[] = [];
  #ready: Promise<void>;
  #listeners = new Set<() => void>();
  #store?: OutboxStore;

  constructor(store?: OutboxStore) {
    this.#store = store;
    this.#ready = this.#load();
  }

  async #load() {
    try {
      const text = await this.#store?.load();
      const saved = text ? JSON.parse(text) : null;
      if (saved?.version === OUTBOX_VERSION && Array.isArray(saved.entries)) {
        this.entries = saved.entries.filter((e: PendingChange) => e && typeof e.hostId === "string" && e.cmd?.hostId === e.hostId && typeof e.cmd.idempotencyKey === "string");
      }
    } catch {
      // Unreadable: start empty and keep the bytes until the next change is saved.
    }
  }

  ready(): Promise<void> {
    return this.#ready;
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  async #changed() {
    for (const listener of this.#listeners) listener();
    await this.#store?.save(JSON.stringify({ version: OUTBOX_VERSION, entries: this.entries }));
  }

  /** What is waiting for this host, oldest first. */
  pending(hostId: string | undefined): PendingChange[] {
    return hostId ? this.entries.filter((e) => e.hostId === hostId) : [];
  }

  hidden(hostId: string | undefined): Set<string> {
    const out = new Set<string>();
    for (const { cmd } of this.pending(hostId)) if ((cmd.type === "handle" || cmd.type === "stop") && "matterId" in cmd) out.add(cmd.matterId);
    return out;
  }

  /** A goal link still on its way for this row: promotion must not make a second goal. */
  linking(hostId: string | undefined, matterId: string): string | null {
    const e = this.pending(hostId).find(({ cmd }) => cmd.type === "linkGoal" && "matterId" in cmd && cmd.matterId === matterId);
    return e && e.cmd.type === "linkGoal" ? e.cmd.goalId : null;
  }

  async #settle(key: string, outcome: { result: ImprovementMutationResult } | { error: unknown }) {
    if ("result" in outcome) this.entries = this.entries.filter((e) => e.cmd.idempotencyKey !== key);
    else {
      const message = outcome.error instanceof Error ? outcome.error.message : String(outcome.error);
      this.entries = this.entries.map((e) => (e.cmd.idempotencyKey === key ? { ...e, tries: e.tries + 1, lastError: message } : e));
    }
    await this.#changed();
  }

  /**
   * Keeps the change on the device first, then sends it to its own host. Returns the host's
   * answer, or null when it could not be sent: it stays queued for flush().
   */
  async send(hostId: string, call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>, cmd: ImprovementCommand): Promise<ImprovementMutationResult | null> {
    if (cmd.hostId !== hostId) throw new Error("This change belongs to another computer.");
    await this.#ready;
    if (!this.entries.some((e) => e.cmd.idempotencyKey === cmd.idempotencyKey)) {
      this.entries = [...this.entries, { hostId, cmd, tries: 0 }];
      await this.#changed();
    }
    try {
      const result = await call(cmd);
      await this.#settle(cmd.idempotencyKey, { result });
      return result;
    } catch (error) {
      await this.#settle(cmd.idempotencyKey, { error });
      return null;
    }
  }

  /**
   * Sends what is waiting for THIS host again, oldest first, exactly as it was. Changes for other
   * hosts are left alone. Stops at the first one that still cannot be sent.
   */
  async flush(hostId: string, call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>): Promise<{ cmd: ImprovementCommand; result: ImprovementMutationResult }[]> {
    await this.#ready;
    const answered: { cmd: ImprovementCommand; result: ImprovementMutationResult }[] = [];
    for (const { cmd } of this.pending(hostId)) {
      try {
        const result = await call(cmd);
        await this.#settle(cmd.idempotencyKey, { result });
        answered.push({ cmd, result });
      } catch (error) {
        await this.#settle(cmd.idempotencyKey, { error });
        break;
      }
    }
    return answered;
  }

  /** The person gives up on a change that has not reached its computer. */
  async discard(key: string) {
    await this.#ready;
    this.entries = this.entries.filter((e) => e.cmd.idempotencyKey !== key);
    await this.#changed();
  }
}

/** Plain words for what is waiting, for the Following up header. */
export function pendingLabel(pending: PendingChange[]): string | null {
  if (!pending.length) return null;
  const tried = pending.some((e) => e.tries > 0);
  const n = pending.length === 1 ? "1 change" : pending.length + " changes";
  return n + (tried ? " still waiting to reach the computer." : " on the way to the computer.");
}

/** What to tell the person after a change reached its computer from the queue. */
export function answeredLabel(answered: { cmd: ImprovementCommand; result: ImprovementMutationResult }[]): string | null {
  const problems = answered.map(({ result }) => followingError(result)).filter(Boolean);
  if (problems.length) return problems.length === 1 ? "A queued change was not applied: " + problems[0] : problems.length + " queued changes were not applied. Look again and retry.";
  return answered.length ? "Queued changes reached the computer." : null;
}

/**
 * Make it a goal: the goal first, then the link through the queue. When the link cannot be sent,
 * the goal exists and the same link waits; retrying never makes a second goal.
 */
export async function promoteToGoal(
  part: FollowingPart,
  row: Pick<FollowingRow, "matterId" | "revision">,
  outbox: FollowingOutbox,
  { createGoal, call, key }: { createGoal: () => Promise<{ id: string }>; call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>; key?: string },
): Promise<{ state: "linked" | "waiting" | "failed"; goalId?: string; message: string }> {
  const waiting = outbox.linking(part.hostId, row.matterId);
  if (waiting) return { state: "waiting", goalId: waiting, message: "The goal is made. Linking it waits for the computer." };
  const goal = await createGoal();
  const result = await outbox.send(part.hostId, call, followingCommand(part, row, { type: "linkGoal", goalId: goal.id }, key));
  if (!result) return { state: "waiting", goalId: goal.id, message: "The goal is made. Linking it waits for the computer." };
  const problem = followingError(result);
  return problem ? { state: "failed", goalId: goal.id, message: "The goal is made, but it was not linked: " + problem } : { state: "linked", goalId: goal.id, message: "Made a goal and linked it." };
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
