// The panel under the pill for what runs in the background of a chat (Background.tsx): each with what it
// does, how long and Stop. It goes when the last one ends.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, type ReactNode } from "react";
import { create } from "zustand";
import type { ChildWorkRow } from "../src/features/chat/childWork";
import { mount, phoneModule } from "./render-phone";

const now = 1_700_000_720_000;
const row = (id: string, more: Partial<ChildWorkRow> = {}) =>
  ({ id, kind: "command", label: "Rehearse the release", chatId: "c", runId: "r", status: "running", started: now - 720_000, steps: 0, stoppable: true, intent: "npm run rehearse", ...more }) as ChildWorkRow;

function load(list: ChildWorkRow[]) {
  const work = create(() => ({ list }));
  const did: unknown[] = [];
  const module = phoneModule("../src/features/chat/Background", {
    "react-native": { View: "View" },
    "expo-router": { router: { push: (to: unknown) => did.push(to) } },
    "lucide-react-native": new Proxy({}, { get: (_, key) => String(key) }),
    "@/state/hooks": { useChat: () => ({ id: "c" }) },
    "@/state/store": { useApp: { getState: () => ({ running: {}, chats: { c: { runs: { r: {} } } } }) } },
    "@/ui": { Button: "Button", IconTile: "IconTile", space: { sm: 8, md: 12 }, T: "T", Tap: "Tap", useTheme: () => ({ colors: {} }) },
    "./CrewCard": { confirmStop: (...asked: unknown[]) => did.push(asked) },
    "./HelperRail": { commandSheet: (...of: string[]) => of.join("/") },
    "./Updates": { PillPanel: ({ children }: { children: ReactNode }) => children },
    "./useElapsedClock": { useElapsedClock: () => now },
    "./workers": { openWorker: (one: ChildWorkRow) => did.push("worker " + one.id), useChildWork: () => work((state) => state.list) },
  });
  return { ...module, work, did };
}

test("it lists what each does and how long, stops one after a yes, and closes with the last one", async t => {
  const { backgroundPill, useBackground, work, did } = load([row("serve"), row("read", { kind: "subagent", label: "Read the reports", started: now - 5000, latest: { id: "s", label: "Reading page 4" } }), row("old", { runId: "gone", started: now - 800_000, stoppable: false })]);
  assert.equal(typeof useBackground, "function");
  const pill = backgroundPill("c", work.getState().list, true);
  assert.deepEqual([pill.text, pill.spoken], ["3 running in background", "3 running in background"]);
  assert.equal(backgroundPill("c", [], true), undefined);
  const screen = await mount(pill.panel({ x: 1, top: 2 }).render((then?: () => void) => { did.push("closed"); then?.(); }));
  t.after(screen.unmount);
  const tree = screen.root.root;
  const rows = () => tree.findAllByProps({ testID: "background-row" });
  assert.deepEqual(rows().map((one) => one.props.accessibilityLabel), [
    "Read the reports, Subagent, Working · 5s, Reading page 4",
    "Rehearse the release, Background command, Working · 12m 0s, npm run rehearse",
    "Rehearse the release, Background command, Working · 13m 20s, npm run rehearse",
  ]);
  const stops = tree.findAllByType("Button" as never);
  assert.deepEqual(stops.map((one) => one.props.accessibilityLabel), ["Stop Read the reports", "Stop Rehearse the release"], "not the one that can't be");
  await act(async () => stops[1]!.props.onPress());
  assert.deepEqual(did.splice(0), [["c", "serve", "Rehearse the release", "command"]]);
  // A command's output while its turn is here, else what the computer has of it.
  for (const one of rows()) await act(async () => one.props.onPress());
  assert.deepEqual(did.splice(0), ["closed", "worker read", "closed", "c/r/serve", "closed", "worker old"]);
  await act(async () => work.setState({ list: [row("serve", { status: "stopped", finished: now })] }));
  assert.deepEqual([did, rows().length], [["closed"], 0]);
});

test("someone who may not stop the chat's work sees no Stop", async t => {
  const { backgroundPanel } = load([row("serve")]);
  const screen = await mount(backgroundPanel({ x: 1, top: 2 }, "c", false).render(() => {}));
  t.after(screen.unmount);
  assert.equal(screen.root.root.findAllByType("Button" as never).length, 0);
});
