import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { BASH_DEFAULT_MAX_BYTES, BASH_DEFAULT_MAX_LINES, BASH_HARD_MAX_BYTES, capBashOutput } from "./output-caps.mjs";

/** What the system prompt says the harness bash tool is for. */
export const SHELL_SNIPPET = "Run a shell command (git, builds, tests, package managers, scripts)";

/** Botkins' own bash rules. They replace Pi's PI_* hint, which this harness doesn't set. */
export const SHELL_GUIDELINES = [
  "Set bash's workdir to run a command in another folder. Don't start a command with `cd <dir> &&`.",
  "Give bash a short description of what the command does, in a few plain words, such as \"Run the tests\". The person sees it in the chat's Activity.",
  "Use read, grep, find and ls to read, search and list files, not cat, grep, rg, find or ls in bash.",
];

const extra = {
  workdir: { type: "string", description: "Folder to run the command in. Relative paths start at the working directory. Use this instead of `cd <dir> &&`." },
  description: { type: "string", description: "A few plain words on what the command does, such as \"Run the tests\". Shown to the person." },
  maxBytes: {
    type: "number",
    description: `Optional byte cap for stdout/stderr (default ${BASH_DEFAULT_MAX_BYTES}, max ${BASH_HARD_MAX_BYTES}). Full output is saved to a temp file when truncated so you can inspect it with read or grep.`,
  },
};

function resolveBashMaxBytes(requested) {
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) return BASH_DEFAULT_MAX_BYTES;
  return Math.max(1024, Math.min(Math.floor(requested), BASH_HARD_MAX_BYTES));
}

/**
 * Pi's bash tool with a workdir, a description, and tighter default output caps (500 lines / 20 KB)
 * plus a `maxBytes` escape hatch and automatic spill file when truncated.
 */
export function harnessShell(definition, cwd) {
  const parameters = { ...definition.parameters, properties: { ...definition.parameters.properties, ...extra } };
  return {
    ...definition,
    description:
      `Execute a bash command in the current working directory. Returns stdout and stderr. ` +
      `Output defaults to the last ${BASH_DEFAULT_MAX_LINES} lines or ${BASH_DEFAULT_MAX_BYTES / 1024}KB (whichever is hit first); ` +
      `when truncated, the complete output is saved to a temp file you can inspect with read or grep, or pass maxBytes (up to ${BASH_HARD_MAX_BYTES / 1024}KB). Optionally provide a timeout in seconds.`,
    promptSnippet: SHELL_SNIPPET,
    promptGuidelines: SHELL_GUIDELINES,
    parameters,
    async execute(id, input, signal, onUpdate, ctx) {
      const { workdir, description: _shown, maxBytes: requestedBytes, ...rest } = input ?? {};
      const maxBytes = resolveBashMaxBytes(requestedBytes);
      const maxLines = maxBytes > BASH_DEFAULT_MAX_BYTES ? 2000 : BASH_DEFAULT_MAX_LINES;
      let nextCtx = ctx;
      if (typeof workdir === "string" && workdir.trim()) {
        const base = ctx?.cwd || cwd;
        const folder = isAbsolute(workdir) ? workdir : resolve(base, workdir);
        const found = await stat(folder).catch(() => null);
        if (!found?.isDirectory()) throw new Error("workdir isn't a folder: " + folder);
        nextCtx = { ...ctx, cwd: folder };
      }
      const result = await definition.execute(id, rest, signal, onUpdate, nextCtx);
      return capBashOutput(result, { maxBytes, maxLines });
    },
  };
}
