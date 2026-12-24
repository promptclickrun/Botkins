#!/usr/bin/env node
// driver-tap.mjs for a computer somebody owns: the model sees and touches the bench's own windows and nothing else.
// Apps and windows of others are taken out of every list before Botkins gets it, and a call that names no window of
// the bench is refused here, before the driver hears of it. BENCH_PIDS is a file with the bench's process ids.
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const driver = spawn(process.env.BENCH_CUA_DRIVER, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
const ours = () => { try { return JSON.parse(readFileSync(process.env.BENCH_PIDS, "utf8")); } catch { return []; } };
const note = (row) => appendFileSync(process.env.BENCH_DRIVER_LOG, JSON.stringify({ at: Date.now(), ...row }) + "\n");
const LISTS = { list_apps: "apps", list_windows: "windows" };
// What names a window of the bench by its process, and what looks at nothing.
const ON_A_WINDOW = new Set(["get_window_state", "verify_state", "click", "double_click", "right_click", "drag", "type_text", "press_key", "hotkey", "set_value", "scroll", "zoom"]);
const HARMLESS = new Set(["check_permissions", "start_session", "end_session", "get_session", "get_config", "get_screen_size"]);
const asked = new Map();

createInterface({ input: process.stdin })
  .on("line", (line) => {
    let said;
    try { said = JSON.parse(line); } catch { return; }
    if (said.method === "tools/call") {
      const { name, arguments: args = {} } = said.params;
      // Input to a whole desktop names no process.
      const window = ON_A_WINDOW.has(name) && ours().includes(Number(args.pid)) && !args.scope && !args.target;
      const prompts = name === "check_permissions" && args.prompt !== false;
      if (prompts || !(window || LISTS[name] || HARMLESS.has(name))) {
        note({ name, refused: true });
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: said.id, result: { isError: true, content: [{ type: "text", text: "Only the windows of the bench can be used." }] } }) + "\n");
        return;
      }
      asked.set(said.id, { name, picture: args.include_screenshot === true, at: performance.now() });
      note({ name, begins: true });
    }
    driver.stdin.write(line + "\n");
  })
  .on("close", () => driver.stdin.end());

createInterface({ input: driver.stdout }).on("line", (line) => {
  let said;
  try { said = JSON.parse(line); } catch { return; }
  const call = asked.get(said.id);
  if (call) {
    asked.delete(said.id);
    const key = LISTS[call.name];
    if (key && said.result) {
      const own = ours();
      const listed = said.result.structuredContent?.[key];
      const kept = { ...said.result.structuredContent, [key]: (Array.isArray(listed) ? listed : []).filter((one) => own.includes(one.pid)) };
      // Whatever else the answer said was about other people's windows.
      said.result = { ...(said.result.isError && { isError: true }), structuredContent: kept, content: [{ type: "text", text: JSON.stringify(kept) }] };
      line = JSON.stringify(said);
    }
    note({ name: call.name, picture: call.picture, ms: Math.round(performance.now() - call.at), failed: Boolean(said.error || said.result?.isError) });
  }
  process.stdout.write(line + "\n");
});

driver.on("exit", (code) => process.exit(code ?? 1));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => driver.kill(signal));
