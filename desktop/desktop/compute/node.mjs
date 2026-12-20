// The shell itself resolves the command. This PATH adapter only sees the real
// argument vector, after shell expansion. Preserve the project's Node version.
import { resolveTool } from "./launch.mjs";
import { nodeArgs } from "./runner.mjs";
const [, , bin, ...args] = process.argv;
const env = { ...process.env };
if (env.BOTKINS_SAVED_NODE_OPTIONS !== undefined) {
  env.NODE_OPTIONS = env.BOTKINS_SAVED_NODE_OPTIONS;
  delete env.BOTKINS_SAVED_NODE_OPTIONS;
}
delete env.ELECTRON_RUN_AS_NODE;
const original = resolveTool(env.PATH, "node", bin);
if (!original) process.exit(127);
const adjusted = nodeArgs(args, env);
process.execve(original, [original, ...adjusted], env);
