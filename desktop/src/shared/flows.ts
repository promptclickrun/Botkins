// Flows: one list for everything a bot does on its own (Face spec pages 6 and 34). It reads the
// routines, workflows, chat schedules and panel refreshes the computer already keeps and gives each
// one row in plain words. Presentation only: every flow keeps its own ID, engine, history and
// delivery, and nothing here creates, copies or saves one. Both apps import it, so it has no React,
// DOM or native imports.
import { OUTCOMES, type RoutineRunOutcome, type RunTone } from "./routineRuns.ts";
import {
  extractConfiguredRepos,
  LEGACY_EVENT_TO_CANONICAL,
  workflowGithubRevokedLabel,
  workflowRunStatusLabel,
} from "./workflowGithub.ts";

/* ---- What the computer keeps, as far as a flow needs it ------------------------------------- */

type FlowCadence =
  | { kind: "once"; date: string; time: string }
  | { kind: "daily" | "weekdays"; time: string }
  | { kind: "weekly"; time: string; days: number[] }
  | { kind: "custom"; cron: string }
  | { kind: "geofence"; label: string; event: "enter" | "exit" | "both" };

export type FlowSchedule = {
  id: number;
  prompt: string;
  nextAt: number | null;
  recurring?: boolean;
  intervalMs?: number;
  cron?: string;
  timezone?: string;
  enabled?: boolean;
  routine?: boolean;
  proactive?: boolean;
  name?: string;
  cadence?: FlowCadence;
  createdAt?: number;
  finishedAt?: number;
  createdBy?: string;
  script?: string;
  followUp?: boolean;
  deliver?: { to: string; chatId?: string };
  notify?: boolean;
  notifyTargets?: unknown;
};
type FlowChat = { id: string; botId: string; title: string; createdBy?: string; completedAt?: number; schedules?: FlowSchedule[] };
type FlowBot = { id: string; name: string };
type FlowRun = {
  id: string;
  chatId: string;
  scheduleId?: number;
  time: number;
  status: string;
  ending?: string;
  silent?: boolean;
  noOutput?: boolean;
  reaction?: unknown;
  revealed?: unknown;
  script?: { timedOut?: boolean };
};
type FlowPanel = {
  id: string;
  botId: string;
  title: string;
  routine: { cron: string; timezone: string; nextAt: number | null; enabled: boolean } | null;
  lastCheck?: { time: number; status: string };
};
type FlowNode = { id: string; kind: string; triggerKind?: string; label?: string; config?: Record<string, any> };
export type FlowWorkflow = {
  id: string;
  name: string;
  enabled: boolean;
  nodes: FlowNode[];
  edges: { from: string; to: string; branch?: string }[];
  createdAt?: number;
  githubRevoked?: { reason: "removed" | "suspended" };
  mode?: string;
};
type FlowWorkflowRun = { id: string; workflowId: string; status: string; startedAt: number; finishedAt?: number | null; error?: string | null };

export type FlowSource = {
  bots: readonly FlowBot[];
  chats: readonly FlowChat[];
  panels?: readonly FlowPanel[];
  workflows?: readonly FlowWorkflow[];
  runs?: readonly FlowRun[];
  /** Newest first, as the computer sends them. */
  workflowRuns?: readonly FlowWorkflowRun[];
  /** Whether a turn is running in this chat now. */
  running?: (chatId: string) => boolean;
  /** What this person may see. A role with only one of the two sees only that one's flows. */
  can: { routines: boolean; workflows: boolean };
};

/* ---- A flow --------------------------------------------------------------------------------- */

export type FlowKind = "routine" | "workflow" | "schedule" | "panel";
export type FlowTriggerKind = "time" | "event" | "conditional" | "manual";
export type FlowStatus = "needs-you" | "attention" | "running" | "on" | "paused" | "finished";

export type Flow = {
  /** Unique in the list: its kind and its own ID. */
  key: string;
  /** The ID it already has: a routine's chat, a workflow, a panel, or a chat with the schedule's number. */
  id: string;
  kind: FlowKind;
  name: string;
  trigger: { kind: FlowTriggerKind; text: string; condition?: string };
  /** Every way it starts, one sentence each. `trigger.text` joins them for the list. */
  starts: string[];
  /** The bot that does the work, first; the others a workflow asks follow. */
  botIds: string[];
  enabled: boolean;
  status: FlowStatus;
  statusLabel: string;
  nextAt: number | null;
  last?: { label: string; tone: RunTone; at: number; runId?: string };
  timezone?: string;
  /** Where its result goes, in words. */
  result: string;
  /** The routine's or schedule's chat. */
  chatId?: string;
  scheduleId?: number;
  createdBy?: string;
  /** Botkins keeps it for a bot that looks out for someone; it is changed on that bot's page. */
  managed?: boolean;
  createdAt: number;
};

/* ---- Words for time ------------------------------------------------------------------------- */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const LISTED_AS_WEEKDAYS = "1,2,3,4,5";

function clock(time: string): string {
  const [h, m] = time.split(":").map(Number);
  return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
}
const listed = (words: string[], last = "and") => (words.length < 2 ? words.join("") : words.slice(0, -1).join(", ") + " " + last + " " + words.at(-1));
function ordinal(n: number): string {
  const tail = n % 100 > 10 && n % 100 < 14 ? "th" : ["th", "st", "nd", "rd"][n % 10] ?? "th";
  return n + tail;
}

/** "Every 2 hours", "Every minute". */
export function everyWords(ms: number): string {
  const units: [number, string][] = [[86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"], [1000, "second"]];
  const [size, name] = units.find(([unit]) => ms % unit === 0 && ms >= unit) ?? [1000, "second"];
  const n = Math.round(ms / size);
  return "Every " + (n === 1 ? name : n + " " + name + "s");
}

/** A cron line in words when it is one of the usual shapes. Anything else is "On a custom schedule". */
export function cronWords(cron: string): string {
  const parts = cron.trim().split(/\s+/);
  const custom = "On a custom schedule";
  if (parts.length !== 5) return custom;
  const [minute, hour, date, month, day] = parts;
  const whole = (value: string, max: number) => /^\d{1,2}$/.test(value) && +value <= max;
  const step = (value: string, of: number) => {
    const n = /^\*\/(\d{1,2})$/.exec(value)?.[1];
    // "*/7" restarts at the top of the hour, so only a step that divides evenly is "every 7".
    return n && +n > 0 && of % +n === 0 ? +n : 0;
  };
  if (month !== "*") return custom;
  if (date === "*" && day === "*") {
    if (hour === "*") {
      if (minute === "*") return "Every minute";
      if (step(minute, 60)) return everyWords(step(minute, 60) * 60_000);
      if (whole(minute, 59)) return +minute === 0 ? "Every hour" : "Every hour at " + minute.padStart(2, "0") + " past";
      return custom;
    }
    if (step(hour, 24) && whole(minute, 59)) return everyWords(step(hour, 24) * 3_600_000);
  }
  if (!whole(minute, 59) || !whole(hour, 23)) return custom;
  const time = hour.padStart(2, "0") + ":" + minute.padStart(2, "0");
  if (date === "*" && day === "*") return "Daily at " + clock(time);
  if (date !== "*" && day === "*") return whole(date, 31) && +date > 0 ? "Monthly on the " + ordinal(+date) + " at " + clock(time) : custom;
  if (date !== "*") return custom;
  if (day === "1-5" || day === LISTED_AS_WEEKDAYS) return "Weekdays at " + clock(time);
  if (/^[0-6](,[0-6])*$/.test(day)) return cadenceWords({ kind: "weekly", time, days: day.split(",").map(Number) });
  return custom;
}

export function cadenceWords(cadence: FlowCadence): string {
  switch (cadence.kind) {
    case "once":
      return "Once on " + new Date(cadence.date + "T12:00").toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" }) + " at " + clock(cadence.time);
    case "daily":
      return "Daily at " + clock(cadence.time);
    case "weekdays":
      return "Weekdays at " + clock(cadence.time);
    case "weekly": {
      const days = [...new Set(cadence.days)].sort((a, b) => a - b);
      if (days.length === 7) return "Daily at " + clock(cadence.time);
      if (days.join() === "0,6") return "Weekends at " + clock(cadence.time);
      return listed(days.map((d) => DAYS[d])) + " at " + clock(cadence.time);
    }
    case "custom":
      return cronWords(cadence.cron);
    case "geofence":
      return placeWords(cadence.label, cadence.event);
  }
}
function placeWords(label: string | undefined, event: string | undefined): string {
  const place = !label || label === "*" ? "a saved place" : label;
  return "When you " + (event === "enter" ? "arrive at " : event === "exit" ? "leave " : "arrive at or leave ") + place;
}

/** When a routine or a chat schedule runs. */
export function scheduleWords(entry: Pick<FlowSchedule, "cadence" | "cron" | "recurring" | "intervalMs">): string {
  if (entry.cadence) return cadenceWords(entry.cadence);
  if (entry.cron) return cronWords(entry.cron);
  if (entry.recurring && entry.intervalMs) return everyWords(entry.intervalMs);
  return "Once";
}

/* ---- Words for events ----------------------------------------------------------------------- */

const GITHUB_EVENTS: Record<string, string> = {
  "issue.opened": "an issue opens",
  "issue.closed": "an issue closes",
  "issue.labeled": "an issue gets a label",
  "pr.opened": "a pull request opens",
  "pr.updated": "a pull request is updated",
  "pr.reviewRequested": "a review is requested",
  "pr.reviewSubmitted": "a review is submitted",
  "pr.checksFailed": "checks fail",
  "pr.merged": "a pull request merges",
  comment: "someone comments",
  mention: "someone is mentioned",
  assigned: "work is assigned",
};
const TASK_STATUS: Record<string, string> = { later: "Later", ready: "Ready", working: "Working", review: "Review", blocked: "Blocked", done: "Done", archived: "Archived" };
const CHANNELS: Record<string, string> = { slack: "Slack", telegram: "Telegram", discord: "Discord", imessage: "iMessage", whatsapp: "WhatsApp", signal: "Signal", email: "email" };
const quoted = (text: unknown) => "“" + String(text).trim() + "”";
const words = (value: unknown): string[] => (Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []).map((v) => String(v).trim()).filter(Boolean);

type Names = { bot: (id?: string) => string | undefined; chat: (id?: string) => string | undefined };

/** One trigger as a sentence. */
export function triggerWords(node: FlowNode, names: Names): string {
  const c = node.config ?? {};
  const about = c.titleContains ? " with " + quoted(c.titleContains) + " in its title" : "";
  const saying = c.textContains ? " that says " + quoted(c.textContains) : "";
  switch (node.triggerKind) {
    case "schedule": {
      const kind = c.cadence ?? (c.cron ? "custom" : "daily");
      const time = c.time || "09:00";
      if (kind === "weekly") return cadenceWords({ kind, time, days: Array.isArray(c.days) && c.days.length ? c.days : [1] });
      if (kind === "once" && c.date) return cadenceWords({ kind, date: c.date, time });
      if (kind === "daily" || kind === "weekdays") return cadenceWords({ kind, time });
      return cronWords(c.cron ?? "");
    }
    case "geofence":
      return placeWords(c.label, c.event);
    case "task": {
      const bot = names.bot(c.botId) ?? c.botName;
      const task = (bot ? "one of " + bot + "’s tasks" : "a task") + about;
      const to = words(c.toStatus).map((s) => TASK_STATUS[s.toLowerCase()] ?? s);
      const from = words(c.fromStatus).map((s) => TASK_STATUS[s.toLowerCase()] ?? s);
      if (c.event === "created") return "When " + task + " is created";
      const moves = (from.length ? " from " + listed(from, "or") : "") + (to.length ? " to " + listed(to, "or") : "");
      return "When " + task + (c.event === "any" ? " is created or moves" : " moves") + moves;
    }
    case "chat": {
      const bot = names.bot(c.botId);
      if (c.mentionOnly) return "When " + (bot ?? "a bot") + " is mentioned" + (c.textContains ? " in a message" + saying : "");
      const chat = names.chat(c.chatId);
      return "When a message" + saying + " arrives" + (chat ? " in " + chat : bot ? " for " + bot : "");
    }
    case "routine": {
      const name = names.chat(c.routineChatId)?.replace(/^Routine · /, "") ?? c.routineName;
      const other = name || (c.routineChatId ? "another flow" : "any scheduled flow");
      return c.onlyOnStatus === "failed" ? "When " + other + " fails" : "After " + other + (c.onlyOnStatus === "done" ? " finishes" : " runs");
    }
    case "webhook":
      return "When a webhook arrives";
    case "github": {
      const repos = extractConfiguredRepos(c);
      if (!repos.length) return "When something happens on GitHub";
      const events = [...new Set(words(c.events).flatMap((e) => LEGACY_EVENT_TO_CANONICAL[e] ?? [e]))].map((e) => GITHUB_EVENTS[e]).filter(Boolean);
      const shown = events.length > 3 ? [...events.slice(0, 2), "something else changes"] : events;
      return "When " + (listed(shown, "or") || "something happens") + " in " + repos[0] + (repos.length > 1 ? " or " + (repos.length - 1) + " more" : "");
    }
    case "channel": {
      const from = CHANNELS[String(c.channel ?? "").toLowerCase()] ?? c.channel;
      return "When a message" + saying + " arrives" + (from ? " from " + from : " from a connected channel");
    }
    default:
      return "When you run it";
  }
}

const RULE_WORDS: Record<string, string> = {
  equals: "is", not_equals: "is not", contains: "contains", not_contains: "doesn’t contain", starts_with: "starts with", ends_with: "ends with",
  matches: "matches", in: "is one of", gt: "is more than", gte: "is at least", lt: "is less than", lte: "is at most",
};
/** What a condition step checks: "only if result contains “late”". */
export function conditionWords(node: FlowNode): string {
  const c = node.config ?? {};
  const rules: any[] = Array.isArray(c.rules) ? c.rules.filter((r: any) => r?.field) : [];
  if (!rules.length) return "only if its check passes";
  const said = rules.map((r) => {
    const field = String(r.field).replace(/[_.]+/g, " ");
    if (r.op === "exists") return "there is a " + field;
    if (r.op === "empty") return "there is no " + field;
    return field + " " + (RULE_WORDS[r.op] ?? "matches") + " " + quoted(r.value ?? "");
  });
  return "only if " + said.join(c.match === "any" ? " or " : " and ");
}

/** Joins two sentences that start a flow: "Daily at 9:00 AM, or when a webhook arrives". */
function joinStarts(starts: string[]): string {
  if (starts.length < 2) return starts[0] ?? "When you run it";
  if (starts.length > 2) return starts[0] + ", or " + (starts.length - 1) + " other ways";
  return starts[0] + ", or " + starts[1].replace(/^(When|After|Daily|Every|Weekdays|Weekends|Monthly|Once|On)\b/, (w) => w.toLowerCase());
}

/* ---- Results -------------------------------------------------------------------------------- */

/** How a routine's run ended. The computer's Runs list says the same (link/routine-runs.mjs, routineRunOutcome). */
export function runOutcome(run: Pick<FlowRun, "status" | "ending" | "silent" | "noOutput" | "script">): RoutineRunOutcome {
  if (run.status === "Working") return "running";
  if (run.status === "Stopped" || run.ending === "stopped") return "stopped";
  if (run.status === "Interrupted" || run.ending === "interrupted") return "interrupted";
  if (run.ending === "timed-out" || run.script?.timedOut) return "timedOut";
  if (run.status === "Needs you" || run.ending === "failed") return "failed";
  if (run.silent || run.noOutput) return "quiet";
  return "completed";
}
const RUN_TONE: Record<string, RunTone> = { running: "working", waiting_approval: "warning", completed: "ok", failed: "failed", cancelled: "quiet" };

const ROUTINE_RESULT: Record<string, string> = { none: "Nowhere. It runs quietly", routine: "Its own chat", feed: "Feed", idea: "Ideas", goal: "Goals" };
const STEP_RESULT: Record<string, string> = { feed: "Feed", idea: "Ideas", goal: "Goals", notification: "a notification", github: "GitHub" };
const upperFirst = (text: string) => text.slice(0, 1).toUpperCase() + text.slice(1);

/** Who hears about a workflow, in words. A bot step alerts when it finishes unless it is quiet. */
export function workflowAlerts(workflow: Pick<FlowWorkflow, "nodes">): string {
  const said = [
    ...(workflow.nodes.some((n) => n.kind === "output" && n.config?.destination === "notification") ? ["it sends a notification"] : []),
    ...(workflow.nodes.some((n) => n.kind === "agent" && n.config?.quiet !== true) ? ["a bot finishes its step"] : []),
    ...(workflow.nodes.some((n) => n.kind === "approval") ? ["it needs your approval"] : []),
  ];
  return said.length ? "When " + listed(said, "or") : "Only if a step fails";
}

/* ---- The list ------------------------------------------------------------------------------- */

const STATUS_LABEL: Record<FlowStatus, string> = { "needs-you": "Needs you", attention: "Needs attention", running: "Running", on: "On", paused: "Paused", finished: "Finished" };

function workflowBots(workflow: FlowWorkflow, bots: readonly FlowBot[]): string[] {
  const found: string[] = [];
  const ids = new Map(bots.map((b) => [b.id, b.id]));
  const named = new Map(bots.map((b) => [b.name.toLowerCase(), b.id]));
  // The bots that do a step first, then one that only passes a result on.
  for (const kind of ["agent", "output", "trigger"])
    for (const node of workflow.nodes)
      if (node.kind === kind) {
        const id = ids.get(node.config?.botId) ?? named.get(String(node.config?.botName ?? "").toLowerCase());
        if (id && !found.includes(id) && (kind === "agent" || !found.length)) found.push(id);
      }
  return found;
}

/** Every flow this person may see, in the list's order. Each routine, workflow, schedule and refresh is in it once. */
export function flowsOf(source: FlowSource): Flow[] {
  const botName = (id?: string) => (id ? source.bots.find((b) => b.id === id)?.name : undefined);
  const flows: Flow[] = [];

  if (source.can.routines) {
    // The newest run of each routine, read once: the list has no reason to search every run per row.
    const latest = new Map<string, FlowRun>();
    for (const run of source.runs ?? []) {
      if (run.scheduleId === undefined || (run.reaction && !run.revealed)) continue;
      const key = run.chatId + ":" + run.scheduleId;
      if (!latest.has(key) || latest.get(key)!.time < run.time) latest.set(key, run);
    }
    for (const chat of source.chats)
      for (const entry of chat.schedules ?? []) {
        const run = latest.get(chat.id + ":" + entry.id);
        const outcome = run && runOutcome(run);
        const running = outcome === "running" || (!!entry.routine && !!source.running?.(chat.id));
        const event = entry.cadence?.kind === "geofence";
        const finished = !event && entry.nextAt == null;
        const status: FlowStatus = running ? "running" : entry.enabled === false ? "paused" : finished ? "finished" : "on";
        const bot = botName(chat.botId);
        const check = !!entry.script && entry.followUp === true;
        const start = scheduleWords(entry);
        const to = entry.deliver?.to ?? "routine";
        flows.push({
          key: entry.routine ? "routine:" + chat.id : "schedule:" + chat.id + ":" + entry.id,
          id: entry.routine ? chat.id : chat.id + ":" + entry.id,
          kind: entry.routine ? "routine" : "schedule",
          name: (entry.routine ? entry.name || chat.title.replace(/^Routine · /, "") : entry.prompt) || "Untitled flow",
          trigger: {
            kind: check ? "conditional" : event ? "event" : "time",
            text: start,
            ...(check && { condition: "asks " + (bot ?? "the bot") + " only if its script finds something" }),
          },
          starts: [start],
          botIds: [chat.botId],
          enabled: entry.enabled !== false,
          status,
          statusLabel: STATUS_LABEL[status],
          nextAt: status === "paused" ? null : entry.nextAt,
          ...(run && outcome
            ? { last: { label: OUTCOMES[outcome].label, tone: OUTCOMES[outcome].tone, at: run.time, runId: run.id } }
            : entry.routine && chat.completedAt
              ? { last: { label: "Ran", tone: "quiet" as const, at: chat.completedAt } }
              : {}),
          ...(!event && entry.timezone && { timezone: entry.timezone }),
          result: !entry.routine ? chat.title || "Its chat"
            : to === "chat" ? source.chats.find((c) => c.id === entry.deliver?.chatId)?.title ?? "Chat with " + (bot ?? "the bot")
            : ROUTINE_RESULT[to] ?? ROUTINE_RESULT.routine,
          chatId: chat.id,
          scheduleId: entry.id,
          ...((chat.createdBy ?? entry.createdBy) && { createdBy: chat.createdBy ?? entry.createdBy }),
          ...(entry.proactive && { managed: true }),
          createdAt: entry.createdAt ?? 0,
        });
      }
    for (const panel of source.panels ?? []) {
      const routine = panel.routine;
      if (!routine) continue;
      const status: FlowStatus = routine.enabled ? "on" : "paused";
      const start = cronWords(routine.cron);
      // "Updated" and "No change published" are a panel's own words for a refresh that worked.
      const check = panel.lastCheck;
      const checked = check && (/^(updated|no change)/i.test(check.status) ? { label: check.status, tone: "ok" as const } : OUTCOMES[runOutcome({ status: check.status })]);
      flows.push({
        key: "panel:" + panel.id,
        id: panel.id,
        kind: "panel",
        name: "Refresh " + panel.title,
        trigger: { kind: "time", text: start },
        starts: [start],
        botIds: [panel.botId],
        enabled: routine.enabled,
        status,
        statusLabel: STATUS_LABEL[status],
        nextAt: routine.enabled ? routine.nextAt : null,
        ...(check && checked && { last: { label: checked.label, tone: checked.tone, at: check.time } }),
        timezone: routine.timezone,
        result: "The panel “" + panel.title + "”",
        createdAt: 0,
      });
    }
  }

  if (source.can.workflows) {
    const latest = new Map<string, FlowWorkflowRun>();
    for (const run of source.workflowRuns ?? []) if (!latest.has(run.workflowId) || latest.get(run.workflowId)!.startedAt < run.startedAt) latest.set(run.workflowId, run);
    // An approval that waits is what matters, even when a newer run has finished since.
    const waiting = new Map((source.workflowRuns ?? []).filter((r) => r.status === "waiting_approval").map((r) => [r.workflowId, r]));
    const names: Names = { bot: botName, chat: (id) => (id ? source.chats.find((c) => c.id === id)?.title : undefined) };
    for (const workflow of source.workflows ?? []) {
      const triggers = workflow.nodes.filter((n) => n.kind === "trigger");
      const pipeline = workflow.mode === "pipeline";
      const starts = pipeline ? ["When a task moves through its stages"] : triggers.map((t) => triggerWords(t, names));
      const first = new Set(triggers.map((t) => t.id));
      const check = workflow.nodes.find((n) => n.kind === "condition" && workflow.edges.some((e) => e.to === n.id && first.has(e.from)));
      const timed = triggers.filter((t) => t.triggerKind === "schedule");
      const next = timed.map((t) => t.config?.nextAt).filter((t): t is number => typeof t === "number");
      const run = waiting.get(workflow.id) ?? latest.get(workflow.id);
      const revoked = workflowGithubRevokedLabel(workflow.githubRevoked);
      const status: FlowStatus = run?.status === "waiting_approval" ? "needs-you" : run?.status === "running" ? "running" : !workflow.enabled ? "paused" : revoked ? "attention" : "on";
      const outputs = workflow.nodes.filter((n) => n.kind === "output").map((n) => {
        const to = n.config?.destination ?? "chat";
        return to === "chat" ? names.chat(n.config?.chatId) ?? "chat with " + (botName(n.config?.botId) ?? n.config?.botName ?? "the bot") : STEP_RESULT[to] ?? "chat";
      });
      flows.push({
        key: "workflow:" + workflow.id,
        id: workflow.id,
        kind: "workflow",
        name: workflow.name || "Untitled flow",
        trigger: {
          kind: check ? "conditional" : timed.length ? "time" : pipeline || triggers.some((t) => (t.triggerKind ?? "manual") !== "manual") ? "event" : "manual",
          text: joinStarts(starts),
          ...(check && { condition: conditionWords(check) }),
        },
        starts,
        botIds: workflowBots(workflow, source.bots),
        enabled: workflow.enabled,
        status,
        statusLabel: status === "attention" && revoked ? revoked : STATUS_LABEL[status],
        nextAt: workflow.enabled && next.length ? Math.min(...next) : null,
        ...(run && { last: { label: workflowRunStatusLabel(run), tone: RUN_TONE[run.status] ?? "quiet", at: run.startedAt, runId: run.id } }),
        ...(timed[0]?.config?.timezone && { timezone: String(timed[0].config.timezone) }),
        result: outputs.length ? upperFirst(listed([...new Set(outputs)])) : pipeline ? "The task" : "Its run history",
        createdAt: workflow.createdAt ?? 0,
      });
    }
  }
  return sortFlows(flows);
}

const RANK: Record<FlowStatus, number> = { "needs-you": 0, attention: 1, running: 2, on: 3, paused: 4, finished: 5 };
/** What needs the person, what runs now, then what comes next by the clock, whatever engine keeps it. Events have no time, so they follow by name. */
export function sortFlows(flows: readonly Flow[]): Flow[] {
  return [...flows].sort((a, b) =>
    RANK[a.status] - RANK[b.status] ||
    // Two flows with no next time give NaN here, which falls through to the name.
    (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity) ||
    (a.status === "finished" ? (b.last?.at ?? b.createdAt) - (a.last?.at ?? a.createdAt) : 0) ||
    a.name.localeCompare(b.name) || a.key.localeCompare(b.key));
}

export type FlowGroup = { title: "Needs you" | "On autopilot" | "Paused" | "Finished"; flows: Flow[] };
/** The list's parts, by state and never by engine. An empty part is left out. */
export function flowGroups(flows: readonly Flow[]): FlowGroup[] {
  const of = (title: FlowGroup["title"], ...statuses: FlowStatus[]) => ({ title, flows: flows.filter((f) => statuses.includes(f.status)) });
  return [of("Needs you", "needs-you", "attention"), of("On autopilot", "running", "on"), of("Paused", "paused"), of("Finished", "finished")].filter((g) => g.flows.length);
}

/** The flow an old or a new link names: its key, or the routine's chat ID or workflow ID it always had. */
export function findFlow(flows: readonly Flow[], ref: string | null | undefined): Flow | undefined {
  if (!ref) return undefined;
  return flows.find((f) => f.key === ref) ?? flows.find((f) => f.id === ref);
}

/** What comes next, in a few words. `when` is the app's own way to say a time. */
export function nextWords(flow: Pick<Flow, "status" | "statusLabel" | "nextAt" | "trigger">, when: (time: number) => string): string {
  if (flow.status === "needs-you") return "Waiting for approval";
  if (flow.status === "attention") return flow.statusLabel;
  if (flow.status === "running") return "Running now";
  if (flow.status === "paused") return "Paused";
  if (flow.status === "finished") return "Finished";
  if (flow.nextAt != null) return when(flow.nextAt);
  return flow.trigger.kind === "manual" ? "When you run it" : "Listening";
}

/** The trigger with its check: "Every 2 hours, only if there is a result". */
export const triggerLine = (flow: Pick<Flow, "trigger">) => flow.trigger.text + (flow.trigger.condition ? ", " + flow.trigger.condition : "");

/* ---- Asking a bot --------------------------------------------------------------------------- */

/** Things to say to a bot to start a flow. A tap puts one in the box; nothing is sent. */
export const FLOW_IDEAS = [
  "Every weekday at 8, send me a short brief for the day",
  "When a task moves to Review, sum up the result in chat",
  "Check the delivery page every 2 hours and tell me only if something changed",
];
/** The message that asks a bot for a new flow. The bot's own routine and workflow tools make it, so it lands in the same list. */
export const newFlowMessage = (text: string) => "Set this up as a flow. Use a routine for a schedule, or a workflow for an event or several steps.\n\n" + text.trim();
/** The ID a flow has on its own computer. With several computers in one view, both apps put "rh~<computer>~" before it, which a bot's tools don't know. */
export const ownFlowId = (id: string) => id.replace(/^rh~[^~]+~/, "");
/** The message that asks a bot to change one flow, by the ID its tools take. */
export const changeFlowMessage = (flow: Pick<Flow, "kind" | "id" | "name">, text: string) =>
  "Change my flow “" + flow.name + "” (" + (flow.kind === "workflow" ? "workflow" : "routine") + " " + ownFlowId(flow.id) + "), and keep the same one.\n\n" + text.trim();
