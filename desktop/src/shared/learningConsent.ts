// Learn as you go, on desktop and phone ("learning-policy-v1", desktop/desktop/learning-policy.mjs): the approved
// words, when the first-agent setup asks, how a change is sent and retried, and the on-demand history rows.
// Plain logic with no React, DOM or native imports (desktop/test/learning-consent.test.mjs and the phone's
// tests/learning-consent.test.ts run it).
//
// - The setup question shows only to the computer's owner, only while no device has answered it
//   (`needsAnswer`). Leaving setup without an answer records "skip", so no device asks again.
// - Each change the person makes is one intent with one request id. A retry (lost reply, app closed mid-send,
//   phone offline) resends the same id, so it applies once. A newer change to the same switch replaces an
//   unsent older one.
// - Every change, setup answers included, is sent with the revision it was made against: the one shown when the
//   question or switch was on screen. The computer applies it when nothing it changes moved since then
//   (mobile/link-host/learning-rules.mjs decide), so an edit made offline still lands. When something did move,
//   the computer answers "conflict" and the other device's newer choice stands: a device never resends an old tap
//   against a newer revision, since that would turn it into a decision the person didn't make.
// - One exception, tied to this device's own earlier write: a change to a switch made while an earlier write to
//   the same field may already have reached the computer waits for that write's answer (`after`). If the computer
//   applied it (or answers that it already had), the later change is made against the revision the computer
//   reported for it, since that write is what the person saw as done. Any other device's change to that field
//   still conflicts. If the earlier write was refused, the later one keeps its own revision.

export const LEARNING_POLICY_CAP = "learning-policy-v1";

/** The approved copy (Continuous improvement plan, Dec 19 2026). Both apps use these words. */
export const LEARNING_COPY = {
  question: "Should your agents learn as you go?",
  body: "They can learn from your corrections and what works, then quietly improve after chats. This may use more of your AI plan.",
  yes: "Yes, learn as we go",
  no: "Not now",
  /** Screen readers hear which "Not now" this is when the setup screen has another. */
  noLabel: "Not now, agents don't learn yet",
  settingsTitle: "Learning",
  learn: "Learn as you go",
  learnHelp: "Agents learn from your corrections and what works, then quietly improve after chats. This may use more of your AI plan.",
  updates: "Show learning updates",
  updatesHelp: "Off keeps learning quiet: what changed goes to the history, not Feed or Ideas. Decisions and reminders still show.",
  history: "Learning history",
  historyHelp: "What your agents learned, why, and Undo.",
  historyEmpty: "Nothing learned yet.",
  notSavedYet: "Not saved on your computer yet. Botkins tries again when it's back, or try now.",
  historyFailed: "Botkins couldn't read the history for every agent. What shows may be incomplete.",
  answeredYes: "Your agents learn as you go. Change it in Settings › Chat.",
  answeredNo: "Learning is off. Turn it on in Settings › Chat.",
  agentUnavailable: "Learning isn't available for this bot.",
  answeredElsewhere: "Already answered on another device.",
  changedElsewhere: "Changed on another device. Showing the latest.",
  undo: "Undo",
  undoConfirm: "Undo this change? Only what was learned is taken back. Your own edits stay.",
} as const;

/** The parts of the policy view (LearningPolicyView) this logic reads. */
export type PolicyView =
  | { v: 1; available: false; recovery?: { reason: string; message: string } }
  | { v: 1; available: true; revision: number; consent: { state: "unset" | "skipped" | "yes" | "no" | "legacy" }; needsAnswer: boolean; on: boolean; showUpdates: boolean; agents: { id: string; on: boolean }[] };
export type PolicyChange = { requestId: string; expectedRevision: number; setup?: "yes" | "no" | "skip"; botId?: string; learn?: boolean; showUpdates?: boolean; agent?: { botId: string; on: boolean } };
export type PolicyResult = { applied: boolean; reason?: "retry" | "answered" | "conflict"; revision?: number; view: PolicyView };

/** The computer holds its learning record for recovery (marker -1, or a view with `recovery`): nothing is sent there. */
export const policyHeld = (view: PolicyView | null | undefined, marker?: number): boolean => marker === -1 || (!!view && view.available === false && !!view.recovery);
/** The start of the computer's refusal while its record is held (desktop/desktop/learning-policy.mjs recoveryMessage). */
export const LEARNING_PAUSED = "Learning is paused";

/** The message of a computer that holds its learning record for recovery, shown instead of any switch. */
export const recoveryMessage = (view: PolicyView | null | undefined): string | null =>
  view && view.available === false && view.recovery?.message ? view.recovery.message : null;

/** Whether this computer has the policy: its capability, and a view that says available. */
export const policyAvailable = (view: PolicyView | null | undefined): view is Extract<PolicyView, { available: true }> => !!view && view.available === true;

/** The first-agent setup asks only the owner, only while nobody answered on any device. */
export const asksSetup = (view: PolicyView | null | undefined, owner: boolean): boolean => owner && policyAvailable(view) && view.needsAnswer;

/** What the computer decided, in the approved words: its answer wins over this device's tap. */
export function decidedText(view: PolicyView | null | undefined, elsewhere: boolean): string | null {
  if (!policyAvailable(view) || view.consent.state === "unset") return null;
  const decided = view.on ? LEARNING_COPY.answeredYes : LEARNING_COPY.answeredNo;
  return elsewhere ? LEARNING_COPY.answeredElsewhere + " " + decided : decided;
}

/** A request id for one intent: letters, digits, . : - _, within the computer's 1 to 200 characters (learning-rules.mjs). */
export function newRequestId(kind: string, random: () => number = Math.random, now: () => number = Date.now): string {
  const tail = Math.floor(random() * 36 ** 8).toString(36).padStart(8, "0");
  return ("learn-" + kind.replace(/[^\w-]/g, "") + "-" + now().toString(36) + "-" + tail).slice(0, 128);
}

/** One change the person made, kept until the computer answers. `key` names the switch it changes. */
export type Intent = {
  key: "setup" | "learn" | "showUpdates" | `agent:${string}`;
  requestId: string;
  change: PolicyChange;
  base?: boolean | string;
  at: number;
  /** It may have reached the computer (sent at least once): a later change to its field waits for its answer. */
  sent?: boolean;
  /** The request id of this device's earlier write to the same field whose answer this change waits for. */
  after?: string;
};

/** The policy field an intent changes: setup and Learn as you go are both consent. */
export const intentField = (intent: Pick<Intent, "key">) => (intent.key === "setup" || intent.key === "learn" ? "consent" : intent.key);

/**
 * The intent for a setup answer, made against the view the question was shown with (also when the answer is a
 * skip, or the device is offline). A second device's answer is refused as "answered".
 */
export const setupIntent = (answer: "yes" | "no" | "skip", view: Extract<PolicyView, { available: true }>, botId?: string, now = Date.now()): Intent => {
  const requestId = newRequestId("setup-" + answer);
  return { key: "setup", requestId, change: { requestId, expectedRevision: view.revision, setup: answer, ...(botId && { botId }) }, base: "unset", at: now };
};

/** The intent for a switch, made against what the person saw (`view`). */
export function switchIntent(key: "learn" | "showUpdates", value: boolean, view: Extract<PolicyView, { available: true }>, now = Date.now()): Intent {
  const requestId = newRequestId(key);
  return { key, requestId, change: { requestId, expectedRevision: view.revision, [key]: value }, base: key === "learn" ? view.on : view.showUpdates, at: now };
}

export function agentIntent(botId: string, on: boolean, expectedRevision: number): Intent {
  const requestId = newRequestId("agent");
  return { key: `agent:${botId}`, requestId, change: { requestId, expectedRevision, agent: { botId, on } }, at: Date.now() };
}

/** Adds an intent to what waits to be sent: a newer one for the same switch replaces the older. */
export function queueIntent(queue: readonly Intent[], intent: Intent): Intent[] {
  // A newer change replaces an unsent older one to the same switch. One that may have reached the computer stays,
  // and the newer change waits for its answer (`after`).
  const kept = queue.filter((i) => i.key !== intent.key || i.sent);
  const predecessor = [...kept].reverse().find((i) => i.requestId !== intent.requestId && intentField(i) === intentField(intent) && (i.sent || i.after));
  const { after: _drop, ...plain } = intent;
  return [...kept.filter((i) => i.requestId !== intent.requestId), predecessor ? { ...plain, after: predecessor.requestId } : plain];
}

/**
 * The queue once the computer answered `intent`: it leaves, and a change waiting for it (`after`) is released.
 * Applied, or a retry of an applied write: the follower is made against the revision the computer reported for it,
 * never lower than its own. Refused, answered or a conflict: the follower keeps the revision it was made against.
 */
export function afterAnswer(queue: readonly Intent[], intent: Intent, result: PolicyResult | null): Intent[] {
  const applied = !!result && (result.applied || result.reason === "retry") && typeof result.revision === "number";
  return queue
    .filter((i) => i.requestId !== intent.requestId)
    .map((i) => {
      if (i.after !== intent.requestId) return i;
      const { after: _released, ...free } = i;
      if (!applied || result!.revision! <= free.change.expectedRevision) return free;
      return { ...free, change: { ...free.change, expectedRevision: result!.revision! } };
    });
}

export type Settled = { done: true; message?: string };

/**
 * What to do with the computer's answer to an intent: it is always finished. Applied or a retry of one already
 * applied: done. Answered elsewhere: say so. A conflict: the computer already checked whether what this intent
 * changes moved since it was made, so the newer choice stands and the person is told. Never resent.
 */
export function settle(_intent: Intent, result: PolicyResult): Settled {
  if (result.applied || result.reason === "retry") return { done: true };
  if (result.reason === "answered") return { done: true, message: LEARNING_COPY.answeredElsewhere };
  return { done: true, message: LEARNING_COPY.changedElsewhere };
}

export type SendOutcome = { status: "done"; result: PolicyResult; message?: string } | { status: "cancelled" };

/**
 * Sends one intent once, as made, to the computer it was made for, and settles the answer. `current` is asked
 * before the send and after the reply: once the person moved to another computer, lost the owner role or closed
 * the screen, the reply is not applied (desktop/src/LearningSetup.tsx, LearningSettings.tsx). A failure to reach the
 * computer, or its refusal while it holds the record (LEARNING_PAUSED), throws; the caller keeps the intent.
 */
export async function sendIntent(intent: Intent, send: (change: PolicyChange) => Promise<PolicyResult>, current: () => boolean): Promise<SendOutcome> {
  if (!current()) return { status: "cancelled" };
  const result = await send(intent.change);
  if (!current()) return { status: "cancelled" };
  return { status: "done", result, message: settle(intent, result).message };
}

/** What an Undo-able change in the history looks like (BotLearning.history on the computer). */
export type HistoryEntry = {
  id: string;
  at: string;
  target: string;
  change: string;
  why?: string;
  status: "watching" | "kept" | "reverted";
  note?: string;
  byYou?: boolean;
  evidence?: string;
  watch?: string;
  before?: { turns: number; friction: number; rate: number | null };
  after?: { turns: number; friction: number; rate: number | null };
  reason?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: number; model?: string };
  canUndo: boolean;
  undoNote?: string;
};
export type KeptProposal = { id: string; at: string; kind?: "idea" | "share"; title: string; body: string };
/** A content-free repair thread (desktop/hill-climber.mjs openRepair): a label and when, never chat text. */
export type RepairEntry = { id: string; label: string; openedAt: string; status: string; closedAt?: string };

export type HistoryRow = {
  key: string;
  botId: string;
  botName: string;
  at: string;
  title: string;
  reason: string;
  status: string;
  details: { label: string; value: string }[];
  /** The change id to send as setBotLearning(botId, { undo }), when Undo can take it back. */
  undo?: string;
  undoNote?: string;
};

const FILES: Record<string, string> = {
  memory: "Memory",
  "USER.md": "What it knows about you",
  "AGENTS.md": "How it works",
  "TOOLS.md": "Notes about your devices",
  "PROACTIVE_PREFERENCES.md": "What it tells you about",
};
/** A target in plain words: a file's purpose, or the learned skill's name. */
export const targetLabel = (target: string): string =>
  target.startsWith("skill:") ? "Skill: " + target.slice(6) : FILES[target.split(/[\s:]/)[0]] ?? target;
const STATUS: Record<HistoryEntry["status"], string> = { watching: "Being checked", kept: "Kept", reverted: "Taken back" };
const plain = (text: string) => text.replace(/^\s*[-*+]\s+/, "").trim();
const rateText = (m?: { turns: number; friction: number; rate: number | null }) =>
  !m ? "" : m.rate === null ? "no chats yet" : m.friction + " problem" + (m.friction === 1 ? "" : "s") + " in " + m.turns + " turn" + (m.turns === 1 ? "" : "s") + " (" + m.rate + "%)";
export function usageText(u: HistoryEntry["usage"]): string {
  if (!u) return "";
  const parts = [
    u.input !== undefined || u.output !== undefined ? ((u.input ?? 0) + (u.output ?? 0)).toLocaleString("en-US") + " tokens" : "",
    u.cacheRead ? u.cacheRead.toLocaleString("en-US") + " from cache" : "",
    u.cost ? "$" + (u.cost < 0.01 ? u.cost.toFixed(4) : u.cost.toFixed(2)) : "",
    u.model ?? "",
  ].filter(Boolean);
  return parts.join(" · ");
}

/** One row per change and kept suggestion, newest first, across the owner's agents. */
const REPAIR_STATUS: Record<string, string> = { open: "Working on it", repaired: "Repaired", expired: "Closed" };
export function historyRows(bots: readonly { id: string; name: string; history?: readonly HistoryEntry[]; proposals?: readonly KeptProposal[]; repairs?: readonly RepairEntry[] }[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const bot of bots) {
    for (const h of bot.history ?? []) {
      const details = [
        { label: "Changed", value: targetLabel(h.target) },
        h.evidence ? { label: "Evidence", value: h.evidence } : null,
        h.watch ? { label: "Checking for", value: h.watch } : null,
        h.before ? { label: "Before", value: rateText(h.before) } : null,
        h.after ? { label: "After", value: rateText(h.after) + (h.reason ? ": " + h.reason : "") } : null,
        h.note && !h.byYou ? { label: "Note", value: h.note } : null,
        h.usage ? { label: "Usage", value: usageText(h.usage) } : null,
      ].filter((d): d is { label: string; value: string } => !!d && !!d.value);
      rows.push({
        key: bot.id + ":" + h.id,
        botId: bot.id,
        botName: bot.name,
        at: h.at,
        title: plain(h.change),
        reason: h.why ?? "",
        status: h.status === "reverted" && h.byYou ? "Undone by you" : STATUS[h.status],
        details,
        ...(h.canUndo && { undo: h.id }),
        ...(!h.canUndo && h.undoNote && { undoNote: h.undoNote }),
      });
    }
    for (const p of bot.proposals ?? []) {
      rows.push({ key: bot.id + ":" + p.id, botId: bot.id, botName: bot.name, at: p.at, title: p.title, reason: p.body, status: p.kind === "share" ? "Sharing suggestion kept private" : "Suggestion kept quiet", details: [] });
    }
    // Repairs are shown only with the history (a policy computer): the bot page keeps its own list.
    if (bot.history) for (const r of bot.repairs ?? []) {
      rows.push({ key: bot.id + ":" + r.id, botId: bot.id, botName: bot.name, at: r.openedAt, title: "Repairing: " + r.label, reason: "", status: REPAIR_STATUS[r.status] ?? r.status, details: r.closedAt ? [{ label: "Closed", value: new Date(r.closedAt).toLocaleString() }] : [] });
    }
  }
  return rows.sort((a, b) => b.at.localeCompare(a.at));
}
