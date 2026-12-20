// Spawned detached with a private IPC handle. Only the group leader signals
// its own live group. No negative stored PIDs, tree-kill utilities or PID files.
import { spawn } from "node:child_process";
import { enterScope, processes, stopScope } from "./system.mjs";

let child;
let group = false;
let stopping = false;
let background = false;
let scopeId;
function stop() {
  stopping = true;
  if (scopeId) stopScope(scopeId);
  if (group) process.kill(0, "SIGKILL");
  else if (child && child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
  else process.exit(1);
}
process.on("disconnect", () => { if (!background) stop(); });
process.on("SIGTERM", stop);
process.on("message", async message => {
  if (message.stop) return stop();
  if (child || !message.start) return;
  let root;
  if (process.platform !== "win32") {
    const self = (await processes(process.pid).catch(() => []))[0];
    if (self?.group !== process.pid) return process.exit(1);
    root = { pid: process.pid, birth: self.birth };
    group = true;
  }
  if (stopping) return;
  const { file, args, env, id } = message;
  background = message.background;
  const scope = enterScope(id);
  if (scope) scopeId = id;
  child = spawn(file, args, { env, stdio: "inherit", windowsHide: true });
  child.once("spawn", () => {
    if (process.connected) process.send({ pid: child.pid, root, scope });
  });
  child.once("error", () => process.connected ? process.send({ failed: true }) : stop());
  child.once("exit", async (code, signal) => {
    if (background && group && code === 0) {
      // The intentional service may still be in our group after the shell exits.
      while ((await processes().catch(() => [])).some(p => p.group === process.pid && p.pid !== process.pid && p.parent !== process.pid)) {
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    if (!process.connected) return stop();
    process.send({ exited: true, code, signal });
  });
});
