import { act, createElement as el } from "react";
import { create } from "zustand";
import { installHost, routeMobileCall } from "../src/state/unified";
import { mount, phoneModule } from "./render-phone";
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

test("with several computers in one view, Pi packages are read and changed on the Settings computer only", () => {
  const ctx = { primaryId: "a", settingsHostId: "b", poolIds: ["a", "b"] };
  for (const [method, args] of [["list", []], ["setEnabled", ["pkg", "1.0.0", false]], ["remove", ["pkg", "1.0.0"]]] as const) {
    assert.deepEqual(routeMobileCall("piPackages." + method, [...args], ctx), { kind: "single", hostId: "b", args: [...args] }, method);
    assert.equal(routeMobileCall("piPackages." + method, [...args], { ...ctx, poolIds: ["a"] }).kind, "unavailable", method + " never falls back to the primary");
  }
});

test("the installed Pi packages belong to the Settings computer, and an answer for another one does nothing", async (t) => {
  const useApp = create(() => ({ unified: true, settingsHostId: "b", pairing: { serverId: "a" } }));
  const calls: unknown[][] = [];
  let fail = true;
  const alerts: { text: string; buttons: { text: string; onPress: () => void }[] }[] = [];
  const { InstalledPiPackages } = phoneModule("../src/features/market/PiPackages", {
    "react-native": { Alert: { alert: (_: string, text: string, buttons: never) => alerts.push({ text, buttons }) } },
    "@/features/settings/useFleet": { useHostView: (id: string) => ({ parts: { meta: { name: "Computer " + id } }, link: "online" }) },
    "@/state/hooks": { useCan: () => true, useHostCapability: () => true },
    "@/state/link": { api: {
      "piPackages.list": async () => { if (fail) throw new Error("It didn't load."); return [{ name: "pkg", version: "1.0.0", enabled: true }]; },
      "piPackages.remove": async (...args: unknown[]) => { calls.push(args); },
    } },
    "@/state/store": { useApp },
    "@/state/unified": { installHost },
    "@/ui": new Proxy({ useOnShow: () => true, Row: ({ trailing, ...props }: { trailing: never }) => el("Row", props, trailing) } as Record<string, unknown>, { get: (o, k) => (k in o ? o[k as string] : String(k)) }),
    "@/ui/shownText": { shownText: (text: string) => text },
  });
  const screen = await mount(el(InstalledPiPackages, { refreshed: 0 }));
  t.after(screen.unmount);
  const root = screen.root.root;
  const text = () => root.findAllByType("T").map((node: { props: { children: unknown } }) => node.props.children);
  assert.ok(text().includes("It didn't load."));
  fail = false;
  await act(async () => { screen.root.update(el(InstalledPiPackages, { refreshed: 1 })); });
  assert.ok(!text().includes("It didn't load."), "a refresh that works clears the old error");
  const remove = () => act(async () => { root.findByType("Button").props.onPress(); });
  await remove();
  assert.match(alerts[0].text, /Computer b/);
  await act(async () => { useApp.setState({ settingsHostId: "a" }); alerts[0].buttons[1].onPress(); });
  assert.deepEqual(calls, []);
  await act(async () => { useApp.setState({ settingsHostId: "b" }); });
  await remove();
  await act(async () => { alerts[1].buttons[1].onPress(); });
  assert.deepEqual(calls, [["pkg", "1.0.0"]]);
});
