import { delimiter } from "node:path";
import { resolveTool } from "./launch.mjs";
import { classify } from "./runner.mjs";
import { Compute } from "./host.mjs";
import { supervise } from "./supervise.mjs";

const [, , dir, bin, name, ...args] = process.argv;
const env = { ...process.env };
if (env.BOTKINS_SAVED_NODE_OPTIONS !== undefined) {
  env.NODE_OPTIONS = env.BOTKINS_SAVED_NODE_OPTIONS;
  delete env.BOTKINS_SAVED_NODE_OPTIONS;
}
delete env.ELECTRON_RUN_AS_NODE;
const file = resolveTool(env.PATH, name, bin);
if (!file) process.exit(127);
const job = classify([name, ...args]);
// A provider probe or model process never waits. Keep the adapter in its PATH
// so later tools still see it. Only the outer expensive job takes a lease.
if (job.kind === "unknown") process.execve(file, [file, ...args], env);
env.PATH = env.PATH.split(delimiter).filter(p => p !== bin).join(delimiter);
const controller = new AbortController();
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => controller.abort());
const host = new Compute(dir);
try {
  const result = await supervise(host, { ...job, bot: env.BOTKINS_BOT_ID, tool: name,
    cwd: process.cwd(), file, args, env, inherit: true, signal: controller.signal });
  process.exitCode = result.code ?? 1;
} catch {
  if (!controller.signal.aborted) process.stderr.write("Botkins could not supervise the command.\n");
  process.exitCode = 1;
} finally { host.close(); }
