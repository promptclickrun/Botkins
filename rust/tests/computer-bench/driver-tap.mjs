#!/usr/bin/env node
// Stands between Botkins and the real cua-driver and writes down every driver call: the bench counts
// the window reads from this, not from what Botkins says about itself. Botkins is pointed here with
// BOTKINS_CUA_DRIVER_BIN; BENCH_CUA_DRIVER names the real driver and BENCH_DRIVER_LOG the file.
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const driver = spawn(process.env.BENCH_CUA_DRIVER, process.argv.slice(2), { stdio: ["pipe", "pipe", "inherit"] });
const asked = new Map();

createInterface({ input: process.stdin })
  .on("line", (line) => {
    try {
      const said = JSON.parse(line);
      if (said.method === "tools/call") asked.set(said.id, { name: said.params.name, picture: said.params.arguments?.include_screenshot === true, at: performance.now() });
    } catch {}
    driver.stdin.write(line + "\n");
  })
  .on("close", () => driver.stdin.end());

createInterface({ input: driver.stdout }).on("line", (line) => {
  try {
    const said = JSON.parse(line);
    const call = asked.get(said.id);
    if (call) {
      asked.delete(said.id);
      const failed = Boolean(said.error || said.result?.isError);
      appendFileSync(process.env.BENCH_DRIVER_LOG, JSON.stringify({ name: call.name, picture: call.picture, ms: Math.round(performance.now() - call.at), failed }) + "\n");
    }
  } catch {}
  process.stdout.write(line + "\n");
});

driver.on("exit", (code) => process.exit(code ?? 1));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => driver.kill(signal));
