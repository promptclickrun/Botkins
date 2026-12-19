// The pinned engine launches this as its shell (both persistent PTY and
// fallback spawn). Leave the approved shell arguments and stream FDs intact.
import { Compute } from "./host.mjs";
import { supervise } from "./supervise.mjs";

const [, , dir, file, ...args] = process.argv;
const { BOTKINS_EXEC_TOKEN: token, BOTKINS_EXEC_OWNER: owner, ELECTRON_RUN_AS_NODE, ...env } = process.env;
if (env.BOTKINS_SAVED_NODE_OPTIONS !== undefined) {
  env.NODE_OPTIONS = env.BOTKINS_SAVED_NODE_OPTIONS;
  delete env.BOTKINS_SAVED_NODE_OPTIONS;
}
const command = args.at(-1) ?? "";
const controller = new AbortController();
for (const name of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(name, () => controller.abort());
const host = new Compute(dir);
try {
  const refs = owner && JSON.parse(owner);
  const result = await supervise(host, {
    token, refs, interactive: !!refs?.interactive, claim: token && host.claim(token, command),
    file, args, command, env, cwd: process.cwd(), inherit: true, signal: controller.signal,
  });
  process.exitCode = result.code ?? (result.signal ? 128 : 1);
} catch {
  if (!controller.signal.aborted) process.stderr.write("Botkins could not start or supervise this command.\n");
  process.exitCode = 1;
} finally { host.close(); }
