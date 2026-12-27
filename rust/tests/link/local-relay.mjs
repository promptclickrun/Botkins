// Run the real relay on loopback, without an upstream push service.
import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const relayFolder = resolve(import.meta.dirname, "../../../mobile/relay");

export async function startRelay(t, port) {
  const data = realpathSync(mkdtempSync(join(tmpdir(), "bk-relay-")));
  const child = spawn(process.execPath, ["--import", join(import.meta.dirname, "relay-ws.mjs"), join(relayFolder, "node/server.mjs")], { env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: data, PUSH_UPSTREAM: "off" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (chunk) => (log += chunk));
  t.after(() => (child.kill("SIGKILL"), rmSync(data, { recursive: true, force: true })));
  for (const end = Date.now() + 10000; ; await sleep(50)) {
    if (await fetch(`http://127.0.0.1:${port}/v1/health`).then((answer) => answer.ok, () => false)) return { child, log: () => log };
    if (Date.now() > end) throw new Error("The relay didn't start.\n" + log);
  }
}
