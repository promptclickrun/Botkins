// Standalone hooks ("hooks-v1") on the phone, as plain data: the starter examples, the editor's
// draft, what Save sends and how a list row and a run read. The event words, outcomes and checks
// are the computer's (desktop/src/shared/hooks.ts); edit them there. The starters, drafts and
// patches follow the desktop app's src/hooksModel.ts so both apps offer the same choices.
// No React Native imports: tests/hooks.test.ts reads it as it is.
import {
  hookBotsLine,
  hookConditionsLine,
  hookDraftProblem,
  hookEventLabel,
  HOOKS_CAPABILITY,
  HOOKS_MARKET_CAPABILITY,
  isToolEvent,
  patternList,
  type Hook,
  type HookEvent,
  type HookInput,
  type HookRun,
  type MarketHookListing,
} from "../../../../desktop/src/shared/hooks";

export * from "../../../../desktop/src/shared/hooks";

/** The editor's fields as typed. `timeout` is the text of its field; `bots` is "all" or the chosen bots' ids on that computer. */
export type HookDraft = {
  name: string;
  description: string;
  event: HookEvent;
  command: string;
  tools: string;
  files: string;
  bots: "all" | string[];
  timeout: string;
  enabled: boolean;
};

export type HookStarter = { id: string; name: string; description: string; event: HookEvent; command: string; tools?: string[]; files?: string[] };

// Each reads the event from standard input as JSON (the plugin hook contract), so it works wherever
// Botkins runs. Only the last line a hook prints is read as its answer. The formatter is the
// Marketplace example's command (desktop/test/fixtures/hook-marketplace/hooks/format-typescript.json).
/** Shown on an empty Hooks page. Using one fills in the editor; nothing is saved or run until Create. */
export const HOOK_STARTERS: HookStarter[] = [
  {
    id: "format-ts",
    name: "Format TypeScript after edits",
    description: "Runs Prettier on each TypeScript file a bot edits.",
    event: "postToolUse",
    tools: ["edit", "write", "patch"],
    files: ["*.ts", "*.tsx"],
    command: `node -e 'let d="";process.stdin.on("data",b=>d+=b).on("end",()=>{const a=JSON.parse(d).toolArgs||{};const f=a.path||a.filePath;if(f)require("child_process").spawnSync("npx",["--no-install","prettier","--write",f],{stdio:"ignore"})})'`,
  },
  {
    id: "block-env",
    name: "Block edits to .env files",
    description: "Denies any tool call on a .env file, so keys stay as you left them.",
    event: "preToolUse",
    files: [".env", ".env.*"],
    command: `echo '{"permissionDecision":"deny","permissionDecisionReason":"Edits to .env files are blocked by a hook."}'`,
  },
  {
    id: "tests-pass",
    name: "Keep going until tests pass",
    description: "Runs the tests when the bot finishes and sends it back while they fail, at most 3 times in a row.",
    event: "agentStop",
    command: `npm test --silent >/dev/null 2>&1 || echo '{"decision":"block","reason":"The tests fail. Fix them, then finish."}'`,
  },
];

export const DEFAULT_TIMEOUT_SEC = 10;

export const starterById = (id: string | undefined) => HOOK_STARTERS.find((starter) => starter.id === id);

export function newDraft(starter?: HookStarter): HookDraft {
  return {
    name: starter?.name ?? "",
    description: starter?.description ?? "",
    event: starter?.event ?? "postToolUse",
    command: starter?.command ?? "",
    tools: (starter?.tools ?? []).join(", "),
    files: (starter?.files ?? []).join(", "),
    bots: "all",
    timeout: String(DEFAULT_TIMEOUT_SEC),
    enabled: true,
  };
}

export function draftFromHook(hook: Hook): HookDraft {
  return {
    name: hook.name,
    description: hook.description ?? "",
    event: hook.event,
    command: hook.command,
    tools: (hook.conditions?.tools ?? []).join(", "),
    files: (hook.conditions?.files ?? []).join(", "),
    bots: hook.bots === "all" ? "all" : [...hook.bots],
    timeout: String(hook.timeoutSec),
    enabled: hook.enabled,
  };
}

/** The time limit typed, in seconds ("2,5" reads as 2.5). NaN when it isn't a number. */
export const timeoutOf = (draft: Pick<HookDraft, "timeout">) => (draft.timeout.trim() ? Number(draft.timeout.trim().replace(",", ".")) : NaN);

/** One sentence about what keeps the draft from saving, or null. Tools and files typed before choosing an event that isn't about a tool are hidden then, and not sent. */
export const draftProblem = (draft: HookDraft) =>
  hookDraftProblem({ ...draft, ...(!isToolEvent(draft.event) && { tools: "", files: "" }), timeoutSec: timeoutOf(draft) });

function conditionsOf(draft: HookDraft): HookInput["conditions"] {
  if (!isToolEvent(draft.event)) return null;
  const tools = patternList(draft.tools);
  const files = patternList(draft.files);
  return tools.length || files.length ? { ...(tools.length && { tools }), ...(files.length && { files }) } : null;
}

/** What Create sends. Conditions are dropped for an event that isn't about a tool. */
export function hookInput(draft: HookDraft): HookInput {
  return {
    name: draft.name.trim(),
    description: draft.description.trim() || null,
    event: draft.event,
    command: draft.command,
    conditions: conditionsOf(draft),
    bots: draft.bots,
    timeoutSec: timeoutOf(draft),
    enabled: draft.enabled,
  };
}

const sameList = (a: string[] = [], b: string[] = []) => a.length === b.length && a.every((item, i) => item === b[i]);

/** What Save sends for a hook that exists: only the fields that changed. Empty when nothing did. */
export function hookPatch(hook: Hook, draft: HookDraft): Partial<HookInput> {
  const next = hookInput(draft);
  const patch: Partial<HookInput> = {};
  if (next.name !== hook.name) patch.name = next.name;
  if ((next.description ?? "") !== (hook.description ?? "")) patch.description = next.description;
  if (next.event !== hook.event) patch.event = next.event;
  if (next.command !== hook.command) patch.command = next.command;
  const was = hook.conditions ?? {};
  const now = next.conditions ?? {};
  if (!sameList(was.tools, now.tools) || !sameList(was.files, now.files)) patch.conditions = next.conditions;
  const bots = next.bots ?? "all";
  if (bots === "all" ? hook.bots !== "all" : hook.bots === "all" || !sameList([...hook.bots].sort(), [...bots].sort())) patch.bots = bots;
  if (next.timeoutSec !== hook.timeoutSec) patch.timeoutSec = next.timeoutSec;
  if (next.enabled !== hook.enabled) patch.enabled = next.enabled;
  return patch;
}

/** Whether saving would run a command the person hasn't saved before: a new hook, or a changed command. */
export const commandChanged = (hook: Hook | undefined, draft: HookDraft) => draft.command.trim() !== "" && (!hook || draft.command !== hook.command);

/** Whether the editor holds changes that Save would send. */
export const draftDirty = (hook: Hook | undefined, draft: HookDraft, start: HookDraft) =>
  hook ? Object.keys(hookPatch(hook, draft)).length > 0 : JSON.stringify(draft) !== JSON.stringify(start);

/** The warning above Save when it would put a new command to work. */
export function runWarning(hook: Hook | undefined, draft: HookDraft, where: string): { title: string; text: string } {
  const when = draft.event === "agentStop" ? "each time a bot finishes" : "at each " + hookEventLabel(draft.event).toLowerCase() + " event";
  return {
    title: hook ? "This changes what runs on " + where : "This command will run on " + where,
    text: "Once saved " + (draft.enabled ? "" : "and switched on ") + "it runs with your account's access " + when + (draft.bots === "all" ? " for every bot" : "") + ". Read it before you save.",
  };
}

/** "Test" for a run the person started, "Chat" for one a chat's event started. */
export const runTrigger = (trigger: "event" | "test") => (trigger === "test" ? "Test" : "Chat");

/** A hook's row: its event and conditions, then its bots. */
export function hookRowLines(hook: Hook, names: (id: string) => string | undefined): string {
  return [[hookEventLabel(hook.event), hookConditionsLine(hook.conditions)].filter(Boolean).join(" · "), hookBotsLine(hook.bots, names)].join("\n");
}

/** A run's line in History: event, Test or Chat, tool, length and a failed command's exit code. */
export function runFacts(run: HookRun, duration: (ms: number) => string): string {
  return [hookEventLabel(run.event), runTrigger(run.trigger), run.toolName, duration(run.ms), run.code != null && run.outcome !== "ok" ? "exit " + run.code : ""].filter(Boolean).join(" · ");
}

/** The count over the list: "2 hooks · 1 on". */
export const hooksTitle = (hooks: Hook[]) => hooks.length + (hooks.length === 1 ? " hook" : " hooks") + " · " + hooks.filter((h) => h.enabled).length + " on";

/** The badge of a Market hook: Update available before Installed, nothing when neither. */
export function hookListingBadge(listing: Pick<MarketHookListing, "installed" | "update">): { label: string; tone: "warning" | "success" } | null {
  if (listing.update) return { label: "Update available", tone: "warning" };
  if (listing.installed?.length) return { label: "Installed", tone: "success" };
  return null;
}

/** "Every tool call" or "Every time" when a hook has no conditions. */
export const conditionsOrEvery = (event: HookEvent, conditions: Hook["conditions"]) => hookConditionsLine(conditions) || (isToolEvent(event) ? "Every tool call" : "Every time");

/**
 * Whether this phone can show a computer's hooks: `owner` only (the calls are the owner's alone),
 * then `update` when the computer's app has no hooks yet, else `open`.
 */
export type HooksGate = "member" | "update" | "open";
export function hooksGate(capabilities: readonly string[] | undefined, member: boolean, capability: typeof HOOKS_CAPABILITY | typeof HOOKS_MARKET_CAPABILITY = HOOKS_CAPABILITY): HooksGate {
  if (member) return "member";
  return capabilities?.includes(capability) ? "open" : "update";
}
