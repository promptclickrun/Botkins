import { briefThreads, chatBotId, waitingItems, workAccess } from "@/features/home/briefActivity";
import { memberCanAccessTask } from "../../link-host/task-roles.mjs";
import { taskDecisionTime } from "../../../desktop/src/shared/inboxDecisions";
import { activityLabel, chatActivity } from "./sessionActivity";
import { isNodeJobRequest } from "./pushRouting";
import type { PhoneParts } from "./store";

type Target = { kind: "chat" | "task" | "workflow" | "request"; id: string; at?: number };
type Signal = {
  host: string; computer: string; bot?: string; context: string; label: string;
  target: Target; time: number;
};
export type Mission = {
  at: number; state: "needs-you" | "working" | "completed" | "idle" | "offline";
  waiting: number; working: number; partial: boolean;
  focus?: Signal; outcome?: Signal; computer: string;
};

/** Disconnects retire live claims immediately. Only a still-paired owner's completed work survives. */
export function offlineMission(previous: Mission | undefined, eligible: ReadonlySet<string>): Mission | undefined {
  if (!previous) return;
  const outcome = previous.state === "completed" ? previous.focus : previous.outcome;
  if (!outcome || !eligible.has(outcome.host)) return;
  return { at: previous.at, state: "offline", waiting: 0, working: 0, partial: true, outcome, computer: outcome.computer };
}

const line = (value: string) => Array.from(value.replace(/\s+/g, " ").trim()).slice(0, 80).join("");
type Source = { host: string; member: boolean; parts: Partial<PhoneParts> };

/** Each source has local IDs and its own viewer. Only the winning rows cross the App Group boundary. */
export function missionSnapshot(sources: Source[], expected: number, now: number, hidden?: ReadonlySet<string>): Mission | undefined {
  const waiting: Signal[] = [], working: Signal[] = [], outcomes: Signal[] = [];
  const names: string[] = [];
  for (const { host, member, parts } of sources) {
    const { live, meta, chats, tasks = [] } = parts;
    const viewer = workAccess(parts, true);
    if (!live || !chats || meta?.serverId !== host || !viewer.live || (member && viewer.personId === "owner")) continue;
    const computer = line(meta.name);
    names.push(computer);
    const bots = new Map(parts.bots?.filter(bot => !bot.hidden).map(bot => [bot.id, bot.name]));
    const threads = new Map(chats.map(chat => [chat.id, chat]));
    function row(target: Target, time: number, label: string, title: string, botId?: string | null): Signal {
      const bot = botId && bots.get(botId);
      return { host, computer, target, time, label: line(label), context: line(title) || computer, bot: bot ? line(bot) : undefined };
    }
    for (const item of waitingItems(parts, () => viewer, now, hidden)) {
      if ("request" in item) {
        const r = item.request;
        const label = r.kind === "permission" || isNodeJobRequest(r) ? "Approval needed" : "Needs your input";
        waiting.push(row({ kind: "request", id: r.id }, item.time, label, threads.get(r.chatId)?.title ?? computer, r.botId));
      } else if ("chat" in item) {
        waiting.push(row({ kind: "chat", id: item.chat.id, at: item.action.at }, item.time, item.summary, item.chat.title, chatBotId(item.chat)));
      } else if ("task" in item) {
        waiting.push(row({ kind: "task", id: item.task.id }, item.time, item.summary, item.task.title, item.task.botId));
      } else {
        waiting.push(row({ kind: "workflow", id: item.run.id }, item.time, "Approval needed", item.label));
      }
    }
    for (const thread of briefThreads({ chats, live, tasks }, () => viewer, now).progress) {
      const activity = thread.kind === "chat" ? chatActivity(live, thread.id) : undefined;
      const label = activity && activity !== "waiting" && activity !== "needs-input" ? activityLabel(activity) : "";
      working.push(row({ kind: thread.kind, id: thread.id }, thread.time, label || "Working…", thread.title, thread.botId));
    }
    for (const task of tasks) {
      if (task.status !== "done" || task.kind === "epic" || !memberCanAccessTask(task, viewer.personId)) continue;
      const time = taskDecisionTime(task);
      if (time > now || now - time >= 86_400_000) continue;
      outcomes.push(row({ kind: "task", id: task.id }, time, task.mergedSha ? "Merged" : "Completed", task.title, task.botId));
    }
  }
  if (!names.length) return;
  const newest = (rows: Signal[]) => rows.sort((a, b) => b.time - a.time)[0];
  const outcome = newest(outcomes);
  const focus = newest(waiting) ?? newest(working) ?? outcome;
  return {
    at: Math.floor(now / 1000), state: waiting.length ? "needs-you" : working.length ? "working" : outcome ? "completed" : "idle",
    waiting: waiting.length, working: working.length, partial: names.length < expected, focus,
    outcome: focus === outcome ? undefined : outcome, computer: focus?.computer ?? (names.length === 1 ? names[0] : `${names.length} computers`),
  };
}
