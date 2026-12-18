// Settings › Hooks as plain data: the starter examples, the editor's draft and what Save sends.
// No React or DOM, so test/hooks-model.test.mjs reads it as it is. src/HooksSettings.tsx draws it;
// the words for events and runs are src/shared/hooks.ts's (shared with the phone).
import { hookDraftProblem, isToolEvent, patternList, type Hook, type HookEvent, type HookInput } from "./shared/hooks.ts";

/** The editor's fields as typed. `bots` is null until the person picks All bots or some bots. */
export type HookDraft = {
  name: string;
  description: string;
  event: HookEvent;
  command: string;
  tools: string;
  files: string;
  bots: "all" | string[] | null;
  timeoutSec: number;
  enabled: boolean;
};

export type HookStarter = { id: string; name: string; description: string; event: HookEvent; command: string; tools?: string[]; files?: string[] };

// Each reads the event from standard input as JSON (the plugin hook contract) with a one-line Node
// program, so it works wherever Botkins runs. Only the last line a hook prints is read as its answer.
const READ_PATH = `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const a=JSON.parse(s).toolArgs||{};process.stdout.write(a.path||a.filePath||a.file_path||"")})'`;

/** Shown on an empty Hooks page. Using one fills in the editor; nothing is saved until Save. */
export const HOOK_STARTERS: HookStarter[] = [
  {
    id: "format-ts",
    name: "Format TypeScript after edits",
    description: "Runs Prettier on each TypeScript file a bot edits.",
    event: "postToolUse",
    tools: ["edit", "write"],
    files: ["*.ts", "*.tsx"],
    command: `npx prettier --write "$(${READ_PATH})"`,
  },
  {
    id: "block-env",
    name: "Block edits to .env files",
    description: "Denies any edit to a .env file, so keys stay as you left them.",
    event: "preToolUse",
    tools: ["edit", "write"],
    files: [".env", ".env.*"],
    command: `echo '{"permissionDecision":"deny","permissionDecisionReason":"Edits to .env files are blocked by a hook."}'`,
  },
  {
    id: "remind-tests",
    name: "Remind the bot to run tests",
    description: "Sends the bot back once to run the tests before it finishes.",
    event: "agentStop",
    command: `node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{if(!JSON.parse(s).stopHookActive)console.log(JSON.stringify({decision:"block",reason:"Run the tests before you finish, and say whether they passed."}))})'`,
  },
];

export const DEFAULT_TIMEOUT_SEC = 10;

export function newDraft(starter?: HookStarter): HookDraft {
  return {
    name: starter?.name ?? "",
    description: starter?.description ?? "",
    event: starter?.event ?? "postToolUse",
    command: starter?.command ?? "",
    tools: (starter?.tools ?? []).join(", "),
    files: (starter?.files ?? []).join(", "),
    bots: "all",
    timeoutSec: DEFAULT_TIMEOUT_SEC,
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
    timeoutSec: hook.timeoutSec,
    enabled: hook.enabled,
  };
}

/** One sentence about what keeps the draft from saving, or null. */
export function draftProblem(draft: HookDraft): string | null {
  if (draft.bots === null) return "Choose at least one bot, or all bots.";
  return hookDraftProblem({ ...draft, bots: draft.bots });
}

function conditionsOf(draft: HookDraft): HookInput["conditions"] {
  if (!isToolEvent(draft.event)) return null;
  const tools = patternList(draft.tools), files = patternList(draft.files);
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
    bots: draft.bots ?? "all",
    timeoutSec: draft.timeoutSec,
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

/** "Test" for a run the person started, "Chat" for one a chat's event started. */
export const runTrigger = (trigger: "event" | "test") => (trigger === "test" ? "Test" : "Chat");

// The Market's "Open in Hooks": the hook to show when Settings › Hooks opens next.
let nextHook: string | undefined;
export function openHookNext(id: string) {
  nextHook = id;
}
export function takeHookToOpen(): string | undefined {
  const id = nextHook;
  nextHook = undefined;
  return id;
}
