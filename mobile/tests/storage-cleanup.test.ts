// Settings › Storage: what cleaning up would do shows as you choose, one button asks with the backup's place,
// and nothing goes before the person confirms. A failed look says so and offers to try again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

function load(prune: (options: { dryRun: boolean }) => Promise<unknown>) {
  const calls: { dryRun: boolean }[] = [];
  const alerts: { title: string; body?: string; buttons?: { text: string; onPress?: () => void }[] }[] = [];
  const settings = { workspacePrune: { auto: false, keepDays: 30, mode: "delete" } };
  const { default: Storage } = phoneModule("../src/features/settings/Storage", {
    "react-native": { View: "View", Alert: { alert: (title: string, body?: string, buttons?: []) => alerts.push({ title, body, buttons }) } },
    "@/features/bots/FaceMarket": { DownloadStorage: "DownloadStorage" },
    "@/state/hooks": { useCapability: () => true, useOnline: () => true, usePart: () => ({ you: { kind: "owner" } }), useSettings: () => settings },
    "@/state/link": {
      api: {
        workspaceStats: async () => ({ bytes: 4096, runsBytes: 2048, runCount: 900, chatCount: 12, trimmedRuns: 0 }),
        cacheInfo: async () => ({ bytes: 1024, catalogs: 2 }),
        workspacePrune: (options: { dryRun: boolean }) => (calls.push(options), prune(options)),
      },
      attempt: (work: Promise<unknown>) => work,
    },
    "@/ui": new Proxy({}, { get: (_t, name: string) => (name === "space" ? {} : name) }),
  }) as { default: () => unknown };
  return { Storage, calls, alerts };
}
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 250)));
const found = { mode: "delete", affectedCount: 3, savedBytes: 1024, beforeBytes: 4096, afterBytes: 3072, archivePath: "/data/archive/runs.json.gz" };

test("old runs go only after a confirmation that names the backup", async (t) => {
  const { Storage, calls, alerts } = load(async () => found);
  const page = await mount(el(Storage as never));
  t.after(page.unmount);
  await settle();
  const result = page.root.root.findAll((node) => (node.type as unknown) === "Row" && /^3 runs · frees /.test(String(node.props.title)))[0];
  assert.ok(result, "the page says what would go");
  await act(async () => result.props.trailing.props.onPress());
  assert.ok(calls.length && calls.every((call) => call.dryRun), "asking only looks");
  assert.equal(alerts[0]?.title, "Delete old runs?");
  assert.match(alerts[0]!.body!, /\/data\/archive\/runs\.json\.gz/);
  await act(async () => alerts[0]!.buttons!.find((button) => button.text === "Delete runs")!.onPress!());
  await settle();
  assert.equal(calls.filter((call) => !call.dryRun).length, 1);
});

test("a look that failed says so and can be tried again", async (t) => {
  const { Storage, calls } = load(async () => Promise.reject(new Error("no")));
  const page = await mount(el(Storage as never));
  t.after(page.unmount);
  await settle();
  const row = page.root.root.findByProps({ title: "Couldn't work out what to clean up" });
  const before = calls.length;
  await act(async () => row.props.trailing.props.onPress());
  assert.equal(calls.length, before + 1);
});
