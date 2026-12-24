import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const transport = new URL("../../../../desktop/desktop/link/transport-child.mjs", import.meta.url).href;
const fork = childProcess.fork;
const spawn = childProcess.spawn;
// parity/run.mjs keeps the checkout as cwd. Its host receives the disposable
// folder as argv[2], just like the benchmark lane.
const root = process.argv[1]?.endsWith("/parity/js-host.mjs") ? process.argv[2] : process.cwd();

// EngineInstall probes the managed copy with a PATH-only environment. Without
// HOME the pinned executable tries to open the login user's log even for --version.
childProcess.spawn = (file, args, options) => {
  if (typeof file === "string" && file.startsWith(root + "/data/botkins-harness/") &&
    args?.length === 1 && args[0] === "--version") {
    return spawn(file, args, { ...options, env: { ...options.env, HOME: process.env.HOME } });
  }
  return spawn(file, args, options);
};

// Link deliberately strips the workspace's environment. Keep only the
// benchmark's disposable home and bind guard in the transport subprocess.
childProcess.fork = (file, args, options) => {
  if (file instanceof URL && file.href === transport) {
    const { HOME, DYLD_INSERT_LIBRARIES } = process.env;
    return fork(file, args, { ...options, env: { ...options.env, HOME, DYLD_INSERT_LIBRARIES } });
  }
  return fork(file, args, options);
};
syncBuiltinESMExports();
