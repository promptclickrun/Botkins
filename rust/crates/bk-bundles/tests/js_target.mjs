// A real JavaScript computer for the Rust tests to move a bot to. It reads one JSON call per line on standard input
// ({ op, payload }) and writes one answer per line: { ok } or { err: { message, code } }. Nothing here uses the network.
// Run from rust/crates/bk-bundles with: node tests/js_target.mjs
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desktop = join(here, "../../../../desktop");
// The same clock as the Rust tests, so a trace is as old for both.
const FIXED_NOW = Date.UTC(2026, 0, 15, 12, 30, 45, 123);
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) {
    if (args.length === 0) super(FIXED_NOW);
    else super(...args);
  }
  static now() {
    return FIXED_NOW;
  }
};
console.warn = () => {};
console.error = () => {};
const { Workspace } = await import(pathToFileURL(join(desktop, "test/starter.mjs")).href);
const { fakeClient } = await import(pathToFileURL(join(desktop, "test/fake-copilot.mjs")).href);

const dir = mkdtempSync(join(tmpdir(), "bk-bundles-js-target-"));
const ws = new Workspace(dir, fakeClient().client, () => {});
const peer = { profileId: "owner-profile", serverId: "host-source", serverKey: "source-key", targetId: "host-target", targetKey: "target-key", name: "Source Mac", targetName: "Target Mac", verify: async () => {} };

const reader = createInterface({ input: process.stdin });
for await (const line of reader) {
  if (!line.trim()) continue;
  const { op, payload } = JSON.parse(line);
  try {
    if (op === "@state") {
      process.stdout.write(JSON.stringify({ ok: { bots: ws.state.bots, chats: ws.state.chats, imports: ws.nodeHost.imports } }) + "\n");
    } else {
      const result = op === "capabilities" ? ws.nodeHost.capabilities() : await ws.nodeHost.receive(peer, op, payload);
      process.stdout.write(JSON.stringify({ ok: result ?? null }) + "\n");
    }
  } catch (error) {
    process.stdout.write(JSON.stringify({ err: { message: String(error?.message ?? error), ...(error?.code ? { code: error.code } : {}) } }) + "\n");
  }
}
try {
  ws.nodeHost.close();
  ws.hostDispatch.close();
} catch {}
rmSync(dir, { recursive: true, force: true });
