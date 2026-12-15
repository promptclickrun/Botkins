// Pure inline slash trigger, nested subcommand, and tag-highlight logic shared by desktop
// (desktop/src/slashCommand.ts) and mobile (mobile/src/features/chat/compose.ts).
// No React, DOM, Electron, or React Native dependencies.

/** Recursive subcommand option shape (matches desktop/desktop/link/skill-format.mjs). */
export type SlashOption = {
  name: string;
  description: string;
  hint?: string;
  options?: SlashOption[];
};

/** Minimal capability shape needed for slash triggers, subcommand resolution, and tag highlighting. */
export type SlashCapability = {
  name: string;
  command: string;
  kind: "Command" | "Skill" | "Tool";
  source: string;
  description: string;
  aliases?: string[];
  hint?: string;
  options?: SlashOption[];
  duringTurn?: boolean;
};

/** How many subcommand levels a skill or command can have (desktop/link/skill-format.mjs OPTION_DEPTH). */
export const OPTION_DEPTH = 3;

/** Keep picks through a catalog refresh. Some commands publish choices only in their usage hint. */
export function catalogWithOptions(choices: SlashCapability[], picked: SlashCapability[] = []): SlashCapability[] {
  let list = choices;
  if (picked.length) {
    const seen = new Set(choices.map(c => c.command.toLowerCase()));
    list = [...choices, ...picked.filter(c => !seen.has(c.command.toLowerCase()))];
  }
  return list.map(cap => cap.kind === "Tool" ? cap : expandHints(cap, OPTION_DEPTH));
}

function expandHints<T extends SlashOption>(item: T, depth: number): T {
  if (!depth) return item;
  if (item.options?.length) {
    const options = item.options.map(child => expandHints(child, depth - 1));
    return options.some((child, i) => child !== item.options?.[i]) ? { ...item, options } : item;
  }
  const match = /^(?:\[([\w-]+(?:\|[\w-]+)+)\]|<([\w-]+(?:\|[\w-]+)+)>)(?:\s+(.+))?$/.exec(item.hint?.trim() ?? "");
  if (!match) return item;
  // Every choice has the same remaining arguments. Build that subtree just once.
  const rest = expandHints<SlashOption>({ name: "", description: "", hint: match[3] }, depth - 1);
  const options = (match[1] || match[2]).split("|").map(name => ({ ...rest, name }));
  return { ...item, options };
}

export type SlashInput =
  | { mode: "command"; query: string; start: number; end: number }
  | { mode: "subcommand"; parent: string; path: string[]; query: string; start: number; end: number };

const AFTER_BOUNDARY = /^[\s.,!?;:)\]}]/;
const TRAILING_PUNCT = /[.,!?;:)\]}]+$/;

/**
 * Parse an active "/" trigger or nested subcommand ending at `caret`, anywhere in the prompt:
 * - "/query" at start of prompt or after whitespace / opening bracket
 * - "/parent sub" (up to 3 subcommand levels) at start of prompt or mid-prompt
 * Never matches file paths like "/usr/bin", URLs like "https://...", or mid-word carets like "/brain|storm".
 */
export function parseSlashInput(draft: string, caret = draft.length): SlashInput | null {
  const at = Math.max(0, Math.min(caret, draft.length));
  const before = draft.slice(0, at);
  const after = draft.slice(at);

  const cmd = /(?:^|[\s(\[{])\/([^\s/@#]*)$/.exec(before);
  if (cmd) {
    const query = cmd[1];
    if (query && after && !AFTER_BOUNDARY.test(after)) return null;
    return { mode: "command", query, start: at - query.length - 1, end: at };
  }

  const sub = /(?:^|[\s(\[{])\/([^\s/@#]+)((?: [^\s/@#]+){0,3}) ([^\s/@#]*)$/.exec(before);
  if (sub) {
    const query = sub[3];
    const path = sub[2].split(" ").filter(Boolean);
    if (query && (path.length === OPTION_DEPTH || (after && !AFTER_BOUNDARY.test(after)))) return null;
    const totalLen = 1 + sub[1].length + sub[2].length + 1 + query.length;
    return {
      mode: "subcommand",
      parent: sub[1],
      path,
      query,
      start: at - totalLen,
      end: at,
    };
  }

  return null;
}

/**
 * Replace the active trigger [start, end] with `/${command}` followed by a single space,
 * placing the caret right after the space so nested subcommands open immediately.
 */
export function insertSlashTag(draft: string, start: number, end: number, command: string): { text: string; caret: number } {
  return insertTag(draft, start, end, "/" + command.replace(/^\//, ""));
}

export function insertTag(draft: string, start: number, end: number, token: string) {
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  if (after.startsWith(" ")) {
    const text = before + token + after;
    return { text, caret: before.length + token.length + 1 };
  }
  const text = before + token + " " + after;
  return { text, caret: before.length + token.length + 1 };
}

/** Remove the trigger slice [start, end] cleanly without leaving duplicate spaces behind. */
export function stripSlashRange(draft: string, start: number, end: number): { text: string; caret: number } {
  const before = draft.slice(0, start);
  const after = draft.slice(end);
  if (!before) return { text: after.replace(/^ /, ""), caret: 0 };
  if (!after) {
    const trimmed = before.replace(/ $/, "");
    return { text: trimmed, caret: trimmed.length };
  }
  const cleanAfter = /\s$/.test(before) ? after.replace(/^ /, "") : after;
  return { text: before + cleanAfter, caret: before.length };
}

/**
 * Find the capability matching a typed `/parent` token.
 * Mid-prompt (`atStart === false`) only matches skills; at start (`atStart === true`) matches commands and skills.
 */
export function findSlashParent<T extends SlashCapability>(
  capabilities: readonly T[],
  parent: string,
  atStart: boolean,
): T | undefined {
  const wanted = parent.replace(/^\//, "").toLowerCase();
  if (!wanted) return undefined;
  return capabilities.find((c) => {
    if (c.kind === "Tool") return false;
    if (!atStart && c.kind !== "Skill") return false;
    const names = [c.command, c.name, ...(c.aliases ?? [])].map((n) => n.replace(/^\//, "").toLowerCase());
    return names.includes(wanted);
  });
}

/**
 * The subcommands offered after `path` (the subcommands already typed, matched without case), or
 * none when a word of the path is not one of them.
 */
export function resolveCommandOptions(options: readonly SlashOption[] | undefined, path: readonly string[]): SlashOption[] {
  let level: readonly SlashOption[] = options ?? [];
  for (const word of path) {
    const next = level.find((o) => o.name.toLowerCase() === word.toLowerCase());
    if (!next) return [];
    level = next.options ?? [];
  }
  return [...level];
}

/** An exact typed path opens the same next level as a pick, without needing a space. */
export function slashMenu(input: SlashInput | null, capabilities: readonly SlashCapability[]): SlashInput | null {
  if (!input?.query) return input;
  const parent = input.mode === "command" ? input.query : input.parent;
  const path = input.mode === "command" ? [] : [...input.path, input.query];
  const cap = findSlashParent(capabilities, parent, input.start === 0);
  if (!cap?.options?.length || !resolveCommandOptions(cap.options, path).length) return input;
  return { mode: "subcommand", parent, path, query: "", start: input.start, end: input.end };
}

/** Show a leaf's usage, never insert its placeholder as an argument. */
export function slashArgumentHint(input: SlashInput | null, capabilities: readonly SlashCapability[]): string | undefined {
  if (!input) return;
  const name = input.mode === "command" ? input.query : input.parent;
  const cap = findSlashParent(capabilities, name, input.start === 0);
  if (!cap || (cap.kind !== "Skill" && cap.source !== "Script")) return;
  let current: SlashOption = cap;
  if (input.mode === "subcommand") {
    for (const word of [...input.path, input.query].filter(Boolean)) {
      const next: SlashOption | undefined = current.options?.find(o => o.name.toLowerCase() === word.toLowerCase());
      if (!next) return;
      current = next;
    }
  }
  if (!current.options?.length) return current.hint?.trim() || undefined;
}

/** Match subcommand options by query, prefix matches first. */
export function matchCommandOptions(options: readonly SlashOption[], query: string): SlashOption[] {
  const q = query.toLowerCase();
  return [...options]
    .filter((o) => !q || o.name.toLowerCase().includes(q) || o.description.toLowerCase().includes(q))
    .sort((a, b) => Number(!a.name.toLowerCase().startsWith(q)) - Number(!b.name.toLowerCase().startsWith(q)));
}

/** Subcommands as capability rows under a parent; `names` carries the parent + subcommands already typed. */
export function optionRows(
  parent: Pick<SlashCapability, "kind" | "source">,
  names: { name: string; command: string },
  options: readonly SlashOption[],
): SlashCapability[] {
  return options.map((o) => ({
    name: names.name + " " + o.name,
    command: names.command + " " + o.name,
    source: parent.source,
    description: o.description,
    kind: parent.kind,
    ...(o.hint ? { hint: o.hint } : {}),
    ...(o.options?.length ? { options: o.options } : {}),
  }));
}

/** Whether the draft is a leading `/btw` or `/ask` side question with body text. */
export function isSideCommand(draft: string): boolean {
  return /^\/(?:btw|ask)\s+\S/i.test(draft.trimStart());
}

export type PromptSegment = {
  kind: "text" | "skill" | "tool" | "command" | "reference";
  text: string;
  start: number;
  end: number;
};

const TOOL_SYNTAX = /^tool:[A-Za-z0-9_.:-]+$/;

/**
 * Splits `draft` into plain text and highlighted inline slash tags (`/skill`, `/skill sub`,
 * `/tool:name`, and leading `/command`). Concatenating every segment's `text` reproduces `draft`
 * character-for-character so cursor alignment stays exact in both desktop and mobile inputs.
 */
export function segmentSlashTags(draft: string, capabilities: readonly SlashCapability[]): PromptSegment[] {
  if (!draft || !draft.includes("/")) return draft ? [{ kind: "text", text: draft, start: 0, end: draft.length }] : [];

  const tools = new Map<string, SlashCapability>();
  const skills = new Map<string, SlashCapability>();
  const commands = new Map<string, SlashCapability>();
  for (const cap of capabilities) {
    const cmd = cap.command.replace(/^\//, "").toLowerCase();
    const name = cap.name.replace(/^\//, "").toLowerCase();
    if (cap.kind === "Tool") {
      tools.set(cmd, cap);
      continue;
    }
    const target = cap.kind === "Skill" ? skills : commands;
    if (!target.has(cmd)) target.set(cmd, cap);
    if (!target.has(name)) target.set(name, cap);
    for (const alias of cap.aliases ?? []) {
      const a = alias.replace(/^\//, "").toLowerCase();
      if (!target.has(a)) target.set(a, cap);
    }
  }
  const hasCatalog = capabilities.length > 0;

  const segments: PromptSegment[] = [];
  let cursor = 0;
  const re = /(?:^|[\s(\[{])(\/[^\s/@#]+)/g;
  let match: RegExpExecArray | null;

  while ((match = re.exec(draft)) !== null) {
    const full = match[0];
    const token = match[1];
    const tokenStart = match.index + full.length - token.length;
    const rawEnd = tokenStart + token.length;

    // Never match inside a path like `/usr/bin` where another slash follows immediately.
    if (draft[rawEnd] === "/") continue;

    // Allow trailing punctuation like `/pdf,` or `/tool:search.` without highlighting the punctuation.
    const rawWord = token.slice(1);
    const trimmedWord = rawWord.replace(TRAILING_PUNCT, "");
    const checkWord = (word: string): { kind: "skill" | "tool" | "command"; cap?: SlashCapability } | null => {
      if (!word) return null;
      const lower = word.toLowerCase();
      if (lower.startsWith("tool:")) {
        const hit = tools.get(lower);
        if (hit) return { kind: "tool", cap: hit };
        if (!hasCatalog && TOOL_SYNTAX.test(word)) return { kind: "tool" };
        return null;
      }
      const skill = skills.get(lower);
      if (skill) return { kind: "skill", cap: skill };
      if (tokenStart === 0) {
        const command = commands.get(lower);
        if (command) return { kind: "command", cap: command };
      }
      return null;
    };

    let matched = checkWord(rawWord);
    let tokenEnd = rawEnd;
    if (!matched && trimmedWord && trimmedWord !== rawWord) {
      matched = checkWord(trimmedWord);
      if (matched) tokenEnd = tokenStart + 1 + trimmedWord.length;
    }
    if (!matched) continue;

    // Extend the tag across matched nested subcommands (up to OPTION_DEPTH levels).
    if (matched.cap?.options?.length && tokenEnd === rawEnd) {
      let level: readonly SlashOption[] = matched.cap.options;
      let depth = 0;
      while (level.length > 0 && depth < OPTION_DEPTH) {
        const nextWord = /^ ([^\s/@#]+)/.exec(draft.slice(tokenEnd));
        if (!nextWord) break;
        const wordRaw = nextWord[1];
        const nextRawEnd = tokenEnd + 1 + wordRaw.length;
        if (draft[nextRawEnd] === "/") break;
        let opt = level.find((o) => o.name.toLowerCase() === wordRaw.toLowerCase());
        let consumed = wordRaw.length;
        if (!opt) {
          const clean = wordRaw.replace(TRAILING_PUNCT, "");
          if (clean && clean !== wordRaw) {
            opt = level.find((o) => o.name.toLowerCase() === clean.toLowerCase());
            if (opt) consumed = clean.length;
          }
        }
        if (!opt) break;
        tokenEnd += 1 + consumed;
        if (consumed !== wordRaw.length) break;
        level = opt.options ?? [];
        depth++;
      }
    }

    if (tokenStart > cursor) {
      segments.push({ kind: "text", text: draft.slice(cursor, tokenStart), start: cursor, end: tokenStart });
    }
    segments.push({ kind: matched.kind, text: draft.slice(tokenStart, tokenEnd), start: tokenStart, end: tokenEnd });
    cursor = tokenEnd;
    re.lastIndex = tokenEnd;
  }

  if (cursor < draft.length) {
    segments.push({ kind: "text", text: draft.slice(cursor), start: cursor, end: draft.length });
  }
  return segments;
}
