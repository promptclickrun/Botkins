import { botkinsPrompt } from "../pi/extension-shared.mjs";

/** How the Botkins harness names itself in the opening line of the system prompt. */
export const HARNESS_IDENTITY = "the Botkins harness, the agent runtime Botkins runs in-process (built on the Pi SDK)";

// Pi's own opener (1.x wording and the earlier "expert ... operating inside pi" one).
const PI_OPENER = /\b(?:running|operating) inside pi, a coding agent harness\b/i;
// Pi's bash and PowerShell guideline. Botkins doesn't set PI_* variables in this harness.
const PI_ENV_RULE = /^[ \t]*-[ \t]+You can inspect PI_\* environment variables[^\n]*(?:\n|$)/gm;

/**
 * The system prompt for a Botkins harness session: Botkins' prompt as Pi and OMP get it
 * (botkinsPrompt), with Pi's self-description changed to the Botkins harness and its PI_* hint left out.
 */
export function botkinsHarnessPrompt(system, extra = "") {
  const own = botkinsPrompt(system)
    .replace(PI_OPENER, "running inside " + HARNESS_IDENTITY)
    .replace(PI_ENV_RULE, "");
  return extra ? own + "\n\n" + extra : own;
}
