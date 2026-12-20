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

/** Store a short subject in the outbox, not a clipped copy of the bot's reply. */
function trackSubject(text: string): string {
  const parts = text.slice(0, 1024)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*|__|~~|`/g, "")
    .split(/\n\s*\n|(?:^|\n)\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+|[.!?]\s+/)
    .map((line) => line.replace(/[\s\x00-\x1f\x7f]+/g, " ").trim()
      .replace(/^(?:got it|ok(?:ay)?|sure|yes|done|noted|understood|of course|will do)(?:[,.!:;]+|\s+[-–—])\s*/i, "")
      .replace(/[.!?:;,]+$/, ""))
    .filter(Boolean);
  let subject = parts.find((s) => s.split(" ").length >= 3) ?? parts[0] ?? "";
  if (subject.length > 60) {
    const clause = subject.split(/[:;,]\s|\s[-–—]\s/, 1)[0];
    if (clause.length >= 16 && clause.length <= 60) subject = clause;
    else {
      const end = subject.lastIndexOf(" ", 59);
      subject = subject.slice(0, end >= 16 ? end : 59).replace(/[\uD800-\uDBFF]$/, "") + "…";
    }
  }
  return subject.charAt(0).toUpperCase() + subject.slice(1);
}

/** "Track this" on a message: one private row for that message, checked tomorrow morning by default. */
export function trackCommand(
  part: FollowingPart,
  { botId, chatId, messageTime, text, now }: { botId: string; chatId: string; messageTime: number; text: string; now: number },
  key = newKey(),
): ImprovementCommand {
  const title = trackSubject(text) || "Follow up on this message";
  return {
    version: 1, hostId: part.hostId, idempotencyKey: key, expectedRevision: 0, type: "track", botId,
    sourceId: "chat:" + chatId + ":" + messageTime, title, next: "Check back on this", nextCheckAt: at(now, 1, 9),
  };
}

// Local outcomes are not host receipts. Only null means a retry is still queued.
type SendResult = ImprovementMutationResult | { status: "discarded" } | { status: "unconfirmed" } | null;
type SendChange = (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>;
export const DISCARD_NOTICE = "Discarded the queued change.";
export const UNCONFIRMED_NOTICE = "The computer didn't confirm the change. Check Following up before trying again.";
export const DISCARD_WARNING = "This stops retries. It can't undo a change already sent.";

/** What Track this tells the person. A second Track this of a watched event is not an error. */
export function trackedLabel(result: SendResult, storage: OutboxStorage = "ok"): { text: string; ok: boolean } {
  if (!result) {
    return storage === "ok" || storage === "damaged"
      ? { text: "Saved here. Tracking starts when the computer is back.", ok: true }
      : { text: "Not saved on this device. Keep the app open until the computer is back.", ok: false };
  }
  if (result.status === "discarded") return { text: DISCARD_NOTICE, ok: false };
  if (result.status === "unconfirmed") return { text: UNCONFIRMED_NOTICE, ok: false };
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
/** A goal made for a row whose link has not been kept yet: until it is, the link state is unknown. */
export type PromotionIntent = { hostId: string; matterId: string; at: number };
/**
 * ok: memory and the device agree. unavailable: the kept queue could not be read yet (a phone
 * before its first unlock), so it is neither replaced nor treated as empty. damaged: it could not
 * be parsed; its bytes are kept beside the queue. unsaved: the last write failed.
 */
export type OutboxStorage = "loading" | "ok" | "unavailable" | "damaged" | "unsaved";
const OUTBOX_VERSION = 1;
const entryKey = (e: { hostId: string; cmd: { idempotencyKey: string } }) => e.hostId + "\n" + e.cmd.idempotencyKey;
const intentKey = (hostId: string, matterId: string) => hostId + "\n" + matterId;
const validEntry = (e: PendingChange) => !!e && typeof e.hostId === "string" && e.cmd?.hostId === e.hostId && typeof e.cmd.idempotencyKey === "string" && typeof e.tries === "number";

/**
 * Changes waiting to reach their computer, kept on the device across restarts. Each is tied to
 * the one host it was made for and only ever sent there, with its own key, so the computer
 * applies it once. A change leaves only when its computer answers or the person discards it.
 *
 * Writes run one at a time, each with the queue as it is when it runs, so an older write never
 * lands after a newer one. Nothing is written until the kept queue has been read: a queue that
 * cannot be read yet is retried before each change, and what was kept is merged with what was
 * queued meanwhile (by host and request ID), never replaced.
 */
export class FollowingOutbox {
  entries: PendingChange[] = [];
  intents: PromotionIntent[] = [];
  storage: OutboxStorage = "loading";
  #store?: OutboxStore;
  #loaded = false;
  #damaged: string[] = [];
  /** Settled or discarded while the kept queue was unreadable: never brought back by a merge. */
  #removed = new Set<string>();
  #restoring: Promise<boolean> | null = null;
  #writes: Promise<void> = Promise.resolve();
  /** The last write failed: memory (including a discard) is not on the device yet. */
  #dirty = false;
  #attempts = new WeakMap<PendingChange, Promise<SendResult>>();
  #promoting = new Map<string, Promise<PromoteResult>>();
  #listeners = new Set<() => void>();

  constructor(store?: OutboxStore) {
    this.#store = store;
    if (!store) {
      this.#loaded = true;
      this.storage = "ok";
    } else void this.restore();
  }

  /** Reads the kept queue once it can be read. True when memory now holds everything kept. */
  restore(): Promise<boolean> {
    // A write that failed (a discard too) is retried here, outside the write queue.
    if (this.#loaded) return this.#dirty ? this.#persist().then(() => true) : Promise.resolve(true);
    this.#restoring ??= this.#read().finally(() => {
      this.#restoring = null;
    });
    return this.#restoring;
  }

  async #read(): Promise<boolean> {
    let text: string | null;
    try {
      text = (await this.#store!.load()) ?? null;
    } catch {
      this.storage = "unavailable";
      this.#notify();
      return false;
    }
    let saved: { version?: number; entries?: PendingChange[]; intents?: PromotionIntent[]; damaged?: string[] } | null = null;
    if (text) {
      try {
        saved = JSON.parse(text);
        if (saved?.version !== OUTBOX_VERSION || !Array.isArray(saved.entries)) throw new Error("unknown");
        if ((saved.intents !== undefined && !Array.isArray(saved.intents)) ||
            (saved.damaged !== undefined && !Array.isArray(saved.damaged))) this.#damaged = [text];
      } catch {
        saved = null;
        this.#damaged = [text];
      }
    }
    const entries = saved?.entries ?? [];
    const intents = Array.isArray(saved?.intents) ? saved.intents : [];
    const valid = entries.filter(validEntry);
    const promotions = intents.filter((i) => i && typeof i.hostId === "string" && typeof i.matterId === "string");
    if (text && (valid.length !== entries.length || promotions.length !== intents.length)) this.#damaged = [text];
    if (!this.#damaged.length && Array.isArray(saved?.damaged)) this.#damaged = saved.damaged.filter((d) => typeof d === "string");
    const kept = valid.filter((e) => !this.#removed.has(entryKey(e)));
    const mine = new Map(this.entries.map((e) => [entryKey(e), e]));
    // Kept entries first (they are older), then what was queued meanwhile. One per host + request ID.
    const merged = new Map(kept.map((e) => [entryKey(e), e]));
    for (const [key, entry] of mine) merged.set(key, entry);
    this.entries = [...merged.values()];
    this.intents = [...new Map([...promotions, ...this.intents].map((i) => [intentKey(i.hostId, i.matterId), i])).values()].filter((i) => !this.#removed.has(intentKey(i.hostId, i.matterId)));
    this.#loaded = true;
    this.#removed.clear();
    this.storage = this.#damaged.length ? "damaged" : "ok";
    this.#notify();
    // Write back only when something was merged in, so a plain read never rewrites the device.
    if (mine.size || this.#damaged[0] === text || this.entries.length !== entries.length || this.intents.length !== intents.length) await this.#persist();
    return true;
  }

  /** Resolves after the first read attempt, whether or not the kept queue could be read. */
  async ready(): Promise<void> {
    await this.restore();
  }

  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #notify() {
    for (const listener of this.#listeners) listener();
  }

  /** One write at a time, each of the queue as it is when it runs. */
  async #persist(): Promise<void> {
    this.#notify();
    if (!this.#store) return;
    // Restore can enqueue a merged snapshot. It must never wait behind its own writer.
    if (!this.#loaded && !(await this.restore())) return;
    const write = this.#writes.then(async () => {
      const text = JSON.stringify({ version: OUTBOX_VERSION, entries: this.entries, intents: this.intents, ...(this.#damaged.length && { damaged: this.#damaged }) });
      try {
        await this.#store!.save(text);
        this.#dirty = false;
        this.storage = this.#damaged.length ? "damaged" : "ok";
      } catch {
        this.#dirty = true;
        this.storage = "unsaved";
      }
      this.#notify();
    });
    this.#writes = write;
    return write;
  }

  /** Changes that reached memory and, when storage is ok, this device. */
  kept(): boolean {
    return this.storage === "ok" || this.storage === "damaged";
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

  /** A goal may exist for this row with no link kept (the app stopped in between). */
  promotionUnknown(hostId: string | undefined, matterId: string): boolean {
    return !!hostId && this.intents.some((i) => i.hostId === hostId && i.matterId === matterId) && !this.linking(hostId, matterId);
  }

  #remove(key: string) {
    if (!this.#loaded) this.#removed.add(key);
    this.entries = this.entries.filter((e) => entryKey(e) !== key);
  }

  async send(hostId: string, call: SendChange, cmd: ImprovementCommand): Promise<SendResult> {
    if (cmd.hostId !== hostId) throw new Error("This change belongs to another computer.");
    await this.restore();
    const key = entryKey({ hostId, cmd });
    const pending = this.entries.find((e) => entryKey(e) === key);
    if (pending) return this.#attempt(pending, call);
    this.#removed.delete(key);
    const entry = { hostId, cmd, tries: 0 };
    this.entries = [...this.entries, entry];
    return this.#attempt(entry, call, true);
  }

  // Retry and reconnect must not overtake the first save or send a second copy.
  #attempt(entry: PendingChange, call: SendChange, saveFirst = false): Promise<SendResult> {
    const running = this.#attempts.get(entry);
    if (running) return running;
    const attempt = this.#dispatch(entry, call, saveFirst).finally(() => this.#attempts.delete(entry));
    this.#attempts.set(entry, attempt);
    return attempt;
  }

  async #dispatch(entry: PendingChange, call: SendChange, saveFirst: boolean): Promise<SendResult> {
    if (saveFirst) await this.#persist();
    // Discard can run during persistence. Even a later entry with the same key is a different intent.
    if (!this.entries.includes(entry)) return { status: "discarded" };
    let result: ImprovementMutationResult;
    try {
      result = await call(entry.cmd);
    } catch (error) {
      if (!this.entries.includes(entry)) return { status: "unconfirmed" };
      const message = error instanceof Error ? error.message : String(error);
      const retry = { ...entry, tries: entry.tries + 1, lastError: message };
      this.entries = this.entries.map((e) => e === entry ? retry : e);
      await this.#persist();
      return this.entries.includes(retry) ? null : { status: "unconfirmed" };
    }
    if (this.entries.includes(entry)) {
      this.#remove(entryKey(entry));
      await this.#persist();
    }
    return result;
  }

  /**
   * Sends what is waiting for THIS host again, oldest first, exactly as it was. Changes for other
   * hosts are left alone. Stops at the first one that still cannot be sent.
   */
  async flush(hostId: string, call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>): Promise<{ cmd: ImprovementCommand; result: ImprovementMutationResult }[]> {
    await this.restore();
    const answered: { cmd: ImprovementCommand; result: ImprovementMutationResult }[] = [];
    for (const e of this.pending(hostId)) {
      const running = this.#attempts.get(e);
      const result = await (running ?? this.#attempt(e, call));
      if (!result) break;
      if (running || result.status === "discarded" || result.status === "unconfirmed") continue;
      answered.push({ cmd: e.cmd, result });
    }
    return answered;
  }

  /** Remove a confirmed change from the queue immediately. An RPC already sent may still complete. */
  async discard(key: string, hostId?: string) {
    const matches = (e: PendingChange) => e.cmd.idempotencyKey === key && (hostId === undefined || e.hostId === hostId);
    if (!this.#loaded && !this.entries.some(matches)) await this.restore();
    for (const e of this.entries.filter(matches)) this.#remove(entryKey(e));
    await this.#persist();
  }

  /** Clears an unknown promotion after the person checked Goals. */
  async forgetPromotion(hostId: string, matterId: string) {
    await this.restore();
    if (!this.#loaded) this.#removed.add(intentKey(hostId, matterId));
    this.intents = this.intents.filter((i) => intentKey(i.hostId, i.matterId) !== intentKey(hostId, matterId));
    await this.#persist();
  }

  async #intend(hostId: string, matterId: string) {
    this.intents = [...this.intents.filter((i) => intentKey(i.hostId, i.matterId) !== intentKey(hostId, matterId)), { hostId, matterId, at: Date.now() }];
    await this.#persist();
  }

  /** One promotion per host and row at a time, whatever request ID each caller made. */
  promote(hostId: string, matterId: string, run: () => Promise<PromoteResult>): Promise<PromoteResult> {
    const k = intentKey(hostId, matterId);
    const running = this.#promoting.get(k);
    if (running) return running;
    const next = run().finally(() => this.#promoting.delete(k));
    this.#promoting.set(k, next);
    return next;
  }

  /** Internal to promoteToGoal: keep the intent, make the goal, queue the link, drop the intent. */
  async promoteSteps(part: FollowingPart, row: Pick<FollowingRow, "matterId" | "revision">, createGoal: () => Promise<{ id: string }>, call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>, key?: string): Promise<PromoteResult> {
    const hostId = part.hostId;
    if (!(await this.restore())) return { state: "unknown", message: "This device's saved changes can't be read yet. Try again after unlocking." };
    const waiting = this.linking(hostId, row.matterId);
    if (waiting) return { state: "waiting", goalId: waiting, message: WAITING_LINK };
    if (this.#damaged.length) return { state: "unknown", message: "Saved changes are damaged. Check Goals and link an existing goal instead." };
    if (this.promotionUnknown(hostId, row.matterId)) return { state: "unknown", message: UNKNOWN_GOAL };
    await this.#intend(hostId, row.matterId);
    if (!this.kept()) {
      await this.forgetPromotion(hostId, row.matterId);
      return { state: "unknown", message: "This device couldn't save the change, so no goal was made." };
    }
    const goal = await createGoal();
    const cmd = followingCommand(part, row, { type: "linkGoal", goalId: goal.id }, key);
    // The link is kept with the intent dropped in one write; then it is sent.
    const entry = { hostId, cmd, tries: 0 };
    const k = entryKey(entry);
    this.entries = [...this.entries.filter((e) => entryKey(e) !== k), entry];
    this.intents = this.intents.filter((i) => intentKey(i.hostId, i.matterId) !== intentKey(hostId, row.matterId));
    const result = await this.#attempt(entry, call, true);
    if (!result) return { state: "waiting", goalId: goal.id, message: WAITING_LINK };
    if (result.status === "discarded") return { state: "discarded", goalId: goal.id, message: "Goal kept. The link was discarded." };
    if (result.status === "unconfirmed") return { state: "unknown", goalId: goal.id, message: "Goal kept. Check Following up to see if it was linked." };
    const problem = followingError(result);
    return problem ? { state: "failed", goalId: goal.id, message: "The goal is made, but it was not linked: " + problem } : { state: "linked", goalId: goal.id, message: "Made a goal and linked it." };
  }
}

export type PromoteResult = { state: "linked" | "waiting" | "discarded" | "failed" | "unknown"; goalId?: string; message: string };
const WAITING_LINK = "The goal is made. Linking it waits for the computer.";
const UNKNOWN_GOAL = "A goal may already have been made for this. Check Goals, then clear this to try again.";

/** One queued change in plain words, for its own Discard. */
export function changeLabel(cmd: ImprovementCommand, rows: { matterId: string; what: string }[]): string {
  const what = "matterId" in cmd ? rows.find((r) => r.matterId === cmd.matterId)?.what ?? "a follow-up" : "title" in cmd ? cmd.title : "a follow-up";
  const verb = { track: "Track", snooze: "Snooze", handle: "Mark handled", stop: "Stop tracking", reassign: "Reassign", linkGoal: "Link a goal to" }[cmd.type as string] ?? "Change";
  return verb + ": " + what;
}

/** Plain words for storage trouble, for the Following up header. */
export function storageLabel(storage: OutboxStorage): string | null {
  if (storage === "unavailable") return "Saved changes on this device can't be read yet. New changes wait in memory.";
  if (storage === "unsaved") return "Changes, including any discards, could not be saved on this device yet. Retry, or keep the app open until the computer is back.";
  if (storage === "damaged") return "Some saved changes on this device were damaged and set aside.";
  return null;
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
 * Make it a goal: the goal first, then the link through the queue. Waits for the kept queue to be
 * read, runs once per row at a time, and never makes a goal while an earlier one's link is unknown.
 */
export function promoteToGoal(
  part: FollowingPart,
  row: Pick<FollowingRow, "matterId" | "revision">,
  outbox: FollowingOutbox,
  { createGoal, call, key }: { createGoal: () => Promise<{ id: string }>; call: (cmd: ImprovementCommand) => Promise<ImprovementMutationResult>; key?: string },
): Promise<PromoteResult> {
  return outbox.promote(part.hostId, row.matterId, () => outbox.promoteSteps(part, row, createGoal, call, key));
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
