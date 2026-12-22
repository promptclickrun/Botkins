import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LinkHost } from "../link-host/index.mjs";
import { MockBackend } from "../link-host/mock-backend.mjs";
import { TEAM_METHODS } from "../link-host/team.mjs";
import { type FetchLike, LinkClient, pair } from "../src/link/client";
import type { InstalledPiPackage } from "../src/link/types";

test("a paired phone switches and removes an installed Pi package, and can install none", async (t) => {
  const backend = new MockBackend();
  assert.ok(backend.capabilities.includes("pi-packages-v1"));
  assert.ok(backend.capabilities.includes("pi-packages-remove-v1"));
  const dir = mkdtempSync(join(tmpdir(), "botkins-pi-link-"));
  const host = new LinkHost({ relay: false, dir, backend, port: 0, extraHosts: ["127.0.0.1"] });
  t.after(async () => {
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await host.setEnabled(true);
  const fetcher = fetch as unknown as FetchLike;
  const pairing = await pair(
    fetcher,
    { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code },
    { name: "Phone", platform: "ios" },
  );
  const client = new LinkClient(pairing, { fetch: fetcher, onParts() {}, onState() {} });
  t.after(() => client.stop());
  const { name, version, enabled } = { name: "@botkins/demo-garden", version: "1.0.0", enabled: true };
  const installed = { name, version, enabled };
  assert.deepEqual(await client.call("piPackages.list"), []);
  // An older phone still asks for the catalog: the computer answers none of it.
  for (const [method, args] of [["browse", [{ query: "garden" }]], ["preview", [name]], ["install", [name, version]]] as const)
    await assert.rejects(client.call("piPackages." + method, ...args), method);
  (backend as unknown as { piPackages: Map<string, InstalledPiPackage> }).piPackages.set(name, installed);
  assert.deepEqual(await client.call("piPackages.list"), [installed]);
  assert.equal((await client.call<InstalledPiPackage>("piPackages.setEnabled", name, version, false)).enabled, false);
  assert.deepEqual(await client.call("piPackages.setEnabled", name, version, true), installed);
  await assert.rejects(client.call("piPackages.setEnabled", name, version, "false"), /on or off/);
  await assert.rejects(client.call("piPackages.remove", "../package", version), /installed Pi package/);
  await assert.rejects(client.call("piPackages.remove", name, "1.0.1"), /no longer installed/);
  await client.call("piPackages.remove", name, version);
  assert.deepEqual(await client.call("piPackages.list"), []);
  assert.equal(TEAM_METHODS["piPackages.install"], undefined);
  assert.deepEqual(TEAM_METHODS["piPackages.setEnabled"], ["plugins", "manage"]);
  assert.deepEqual(TEAM_METHODS["piPackages.remove"], ["plugins", "uninstall"]);
});
