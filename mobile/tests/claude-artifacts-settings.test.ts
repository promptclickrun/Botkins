// Settings › Claude artifacts: letting a bot publish by itself is one switch, taking it back asks first,
// and the way to check again shows only while artifacts can't be made.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { mount, phoneModule } from "./render-phone";

function load(status: Record<string, unknown>) {
  const calls: unknown[][] = [];
  const alerts: { title: string; body?: string; buttons: { text: string; onPress?: () => void }[] }[] = [];
  const ui = new Proxy({}, { get: (_t, name: string) => (name === "space" ? {} : name === "useOnShow" ? () => true : name) });
  const answer = async (...call: unknown[]) => (calls.push(call), status);
  const { default: Screen } = phoneModule("../src/features/settings/ClaudeArtifacts", {
    "react-native": { View: "View", Alert: { alert: (title: string, body: string, buttons: []) => alerts.push({ title, body, buttons }) } },
    "@/state/hooks": {
      useBots: () => [{ id: "a", name: "Scout" }, { id: "b", name: "Hidden", hidden: true }, { id: "c", name: "Quill", hidden: true }],
      useCapability: () => true,
      usePart: () => ({ you: { kind: "owner" }, capabilities: ["claude-artifacts-v1"] }),
    },
    "@/state/link": {
      api: { "claudeArtifacts.status": async () => status, "claudeArtifacts.setBotApproval": (...args: unknown[]) => answer("setBotApproval", ...args), "claudeArtifacts.setModel": (...args: unknown[]) => answer("setModel", ...args) },
      attempt: (work: Promise<unknown>) => work,
    },
    "@/state/store": { useApp: (pick: (s: object) => unknown) => pick({ link: "online", synced: true, parts: {} }) },
    "@/ui": ui,
    "./Chat": { ChoiceMenu: "ChoiceMenu" },
    "./shared": { ChoiceRow: "ChoiceRow" },
  }) as { default: () => unknown };
  return { Screen, calls, alerts };
}

test("a bot stops publishing without asking only after a confirmation", async (t) => {
  const { Screen, calls, alerts } = load({ available: true, model: "haiku", grants: [{ botId: "a" }, { botId: "c" }] });
  const page = await mount(el(Screen as never));
  t.after(page.unmount);
  const row = (title: string) => page.root.root.findAll((node) => (node.type as unknown) === "Row" && node.props.title === title)[0];
  assert.equal(row("Scout").props.toggled, true);
  assert.ok(row("Quill"), "a hidden bot that can publish is listed, so it can be stopped");
  assert.equal(row("Hidden"), undefined);
  await act(async () => row("Scout").props.onToggle(false));
  assert.deepEqual(calls, [], "nothing changes before the person confirms");
  assert.equal(alerts[0]?.title, "Stop Scout publishing without asking?");
  await act(async () => alerts[0]!.buttons.find((button) => button.text === "Stop")!.onPress!());
  assert.deepEqual(calls, [["setBotApproval", "a", false]]);
  assert.equal(row("Check again"), undefined);
});

test("while artifacts can't be made, the page says why and offers to check again", async (t) => {
  const { Screen } = load({ available: false, reason: "Sign in to Claude Code.", model: "haiku", installed: true, signedIn: false, grants: [] });
  const page = await mount(el(Screen as never));
  t.after(page.unmount);
  const row = (title: string) => page.root.root.findAll((node) => (node.type as unknown) === "Row" && node.props.title === title)[0];
  assert.match(row("Availability").props.subtitle, /Sign in to Claude Code\./);
  assert.ok(row("Check again"));
  assert.equal(row("Scout"), undefined, "no switches for something that can't happen yet");
  assert.equal(page.root.root.findAllByProps({ title: "Artifact model" }).length, 0);
});
