import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";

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
};

/**
 * Pi's bash tool with a workdir and a description. A workdir runs the command there instead of
 * a `cd` prefix, so Activity shows the command and not the folder. The description is its title.
 */
export function harnessShell(definition, cwd) {
  const parameters = { ...definition.parameters, properties: { ...definition.parameters.properties, ...extra } };
  return {
    ...definition,
    promptSnippet: SHELL_SNIPPET,
    promptGuidelines: SHELL_GUIDELINES,
    parameters,
    async execute(id, input, signal, onUpdate, ctx) {
      const { workdir, description: _shown, ...rest } = input ?? {};
      if (typeof workdir !== "string" || !workdir.trim()) return definition.execute(id, rest, signal, onUpdate, ctx);
      const base = ctx?.cwd || cwd;
      const folder = isAbsolute(workdir) ? workdir : resolve(base, workdir);
      const found = await stat(folder).catch(() => null);
      if (!found?.isDirectory()) throw new Error("workdir isn't a folder: " + folder);
      return definition.execute(id, rest, signal, onUpdate, { ...ctx, cwd: folder });
    },
  };
}
