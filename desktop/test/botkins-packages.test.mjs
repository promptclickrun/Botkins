// Marketplace Pi packages on the Botkins harness: a fixture package (a command, a prompt template
// and a tool) runs in the harness host, never in the main process, and only when switched on.
import test from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BotkinsHarnessProvider } from "../desktop/providers/botkins/index.mjs";
import { packageOf } from "../desktop/providers/botkins/capabilities/packages.capability.mjs";

const source = fileURLToPath(new URL("./fixtures/pi-package-rose", import.meta.url));

function fixture(t, extra = {}) {
  const folder = mkdtempSync(join(tmpdir(), "bk-packages-"));
  const path = join(folder, "packages", "@garden", "pi-rose");
  cpSync(source, path, { recursive: true });
  const store = { enabled: true, version: "1.2.3" };
  const packages = { active: () => store.enabled ? [{ name: "@garden/pi-rose", version: store.version, path }] : [] };
  const provider = new BotkinsHarnessProvider({ dataDir: join(folder, "data"), testFaux: true, packages });
  t.after(async () => { await provider.stop(); rmSync(folder, { recursive: true, force: true }); });
  const asked = [];
  const spec = { folder, sessionId: "rose", model: { source: "alpha", model: "one" }, coding: true,
    handlers: { permission: request => (asked.push(request), { allow: true }) },
    inference: { providers: [{ name: "alpha", config: { baseUrl: "https://invalid.invalid", apiKey: "test" } }] }, ...extra };
  return { provider, spec, store, folder, asked };
}
const commands = inventory => inventory.choices.filter(c => c.native).map(c => c.command).sort();
const run = { };

test("an enabled package's command, template and tool work in the host", async t => {
  const { provider, spec, folder, asked } = fixture(t);
  const session = await provider.openSession(spec);
  assert.deepEqual(commands(await session.inventory()), ["garden", "rose"]);

  // A package command runs in the harness host process, not in this one.
  assert.deepEqual(await session.resolvePrompt("/rose red", run, {}, {}), { kind: "agent-prompt", prompt: "/rose red" });
  await session.send({ prompt: "/rose red" });
  const rose = JSON.parse(readFileSync(join(folder, "rose.txt"), "utf8"));
  assert.equal(rose.args, "red");
  assert.equal(rose.pid, provider.child.pid);
  assert.notEqual(rose.pid, process.pid);

  // A package prompt template expands as on Pi.
  assert.equal(JSON.parse((await session.send({ prompt: "/garden the front yard" })).text).prompt, "Plan a rose garden for the front yard.");

  // A package tool goes through the gate, which always asks for it.
  const reply = JSON.parse((await session.send({ prompt: "faux-call rose_tool" })).text);
  assert.match(reply.tool, /^12 roses from pid \d+$/);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].toolName, "rose_tool");
  assert.equal(asked[0].managed, true);
});

test("a refused package tool does not run", async t => {
  const { provider, spec } = fixture(t, { handlers: { permission: () => ({ allow: false }) } });
  const reply = JSON.parse((await (await provider.openSession(spec)).send({ prompt: "faux-call rose_tool" })).text);
  assert.doesNotMatch(reply.tool, /roses/);
});

test("a disabled package loads nothing, and switching it changes the warm session", async t => {
  const { provider, spec, store, folder } = fixture(t);
  const first = await provider.openSession(spec);
  await first.warm();
  await first.close();
  store.enabled = false;
  const off = await provider.openSession(spec);
  assert.deepEqual(commands(await off.inventory()), []);
  await assert.rejects(off.resolvePrompt("/rose red", run, {}, {}), /Unknown command/);
  assert.equal(JSON.parse((await off.send({ prompt: "/garden x" })).text).prompt, "/garden x");
  assert.equal(existsSync(join(folder, "rose.txt")), false);
  await off.close();
  // A new version is a new warm key too.
  store.enabled = true; store.version = "1.2.4";
  const updated = await provider.openSession(spec);
  assert.notEqual(updated, off);
  assert.deepEqual(commands(await updated.inventory()), ["garden", "rose"]);
});

test("a sources-only or restricted turn gets no package", async t => {
  const { provider, spec, folder } = fixture(t, { sourcesOnly: true, coding: false });
  const session = await provider.openSession(spec);
  assert.deepEqual(session.spec.packages, []);
  assert.deepEqual(commands(await session.inventory()), []);
  await session.send({ prompt: "/rose red" });
  assert.equal(existsSync(join(folder, "rose.txt")), false);
  const reply = JSON.parse((await session.send({ prompt: "faux-call rose_tool" })).text);
  assert.doesNotMatch(reply.tool ?? "", /roses/);
});

test("only a path inside a reviewed package folder belongs to it", () => {
  const packages = [{ name: "a", version: "1.0.0", path: "/data/pkg/a" }];
  assert.equal(packageOf("/data/pkg/a/extension.mjs", packages)?.name, "a");
  assert.equal(packageOf("/data/pkg/ab/extension.mjs", packages), null);
  assert.equal(packageOf(undefined, packages), null);
});
