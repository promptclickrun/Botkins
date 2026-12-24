// The updater of a release before this one starts the new version's command with Node.js, by this
// path. The command itself is one program: bin/botkins beside this folder.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const program = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "botkins");
const child = spawn(program, process.argv.slice(2), { stdio: "inherit" });
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  console.error("botkins: " + program + " could not be started: " + error.message);
  process.exit(1);
});
child.on("exit", (code, signal) => process.exit(signal ? 1 : code));
