// The phone's learning screens (src/features/firstRun/LearningQuestion.tsx, src/features/settings/Learning.tsx),
// rendered with the test renderer: the approved words, owner-only asking, an answer kept for an offline computer,
// and Undo behind a confirm. Synthetic data only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, createElement as el } from "react";
import { create } from "zustand";
import { mount, phoneModule } from "./render-phone";
import * as shared from "../../desktop/src/shared/learningConsent";

const ui = {
  Button: (p: Record<string, unknown>) => el("Button", p),
  Group: (p: { children?: unknown }) => el("Group", null, p.children as never),
  Row: (p: Record<string, unknown>) => el("Row", p),
  T: (p: { children?: unknown }) => el("T", null, p.children as never),
  space: { xs: 4, sm: 8, md: 12 },
  useTheme: () => ({ colors: { faint: "f" } }),
};
const view = (over: Record<string, unknown> = {}) => ({ v: 1, available: true, revision: 1, consent: { state: "unset" }, needsAnswer: true, on: false, showUpdates: false, ...over });

function question({ member = false, cap = true, policy = view() } = {}) {
  const answers: string[] = [];
  const useLearning = create<Record<string, unknown>>(() => ({ host: "mac", view: policy, queue: [], message: "", sending: false }));
  const app = { parts: { meta: { you: { kind: member ? "member" : "owner" }, capabilities: cap ? [shared.LEARNING_POLICY_CAP] : [] } } };
  const mod = phoneModule("../src/features/firstRun/LearningQuestion", {
    "react-native": { View: (p: { children?: unknown }) => el("View", null, p.children as never) },
    "@/state/learning": { useLearning, loadLearning: async () => {}, answerSetup: async (a: string) => void answers.push(a) },
    "@/state/store": { useApp: Object.assign((pick: (s: unknown) => unknown) => pick(app), { getState: () => app }) },
    "@/ui": ui,
    "../../../../desktop/src/shared/learningConsent": shared,
  });
  return { mod, answers, useLearning };
}

test("the first-bot question asks the owner once, in the approved words, and records the tap", async () => {
  const { mod, answers } = question();
  const v = await mount(el(mod.LearningQuestion, { primary: true }));
  const texts = v.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => n.props.children);
  assert.ok(texts.includes(shared.LEARNING_COPY.question) && texts.includes(shared.LEARNING_COPY.body));
  const buttons = v.root.root.findAll((n) => (n.type as unknown) === "Button");
  assert.deepEqual(buttons.map((b) => b.props.title), ["Yes, learn as we go", "Not now"]);
  assert.equal(buttons[1].props.accessibilityLabel, shared.LEARNING_COPY.noLabel);
  await act(async () => buttons[0].props.onPress());
  assert.deepEqual(answers, ["yes"]);
  const after = v.root.root.findAll((n) => (n.type as unknown) === "T").map((n) => n.props.children);
  assert.ok(after.includes(shared.LEARNING_COPY.answeredYes));
  await v.unmount();
});

test("a member, another computer, an older computer or an answered question shows nothing", async () => {
  for (const [opts, primary] of [[{ member: true }, true], [{}, false], [{ cap: false }, true], [{ policy: view({ consent: { state: "skipped" }, needsAnswer: false }) }, true]] as const) {
    const { mod } = question(opts as never);
    const v = await mount(el(mod.LearningQuestion, { primary }));
    assert.equal(v.root.toJSON(), null, JSON.stringify(opts));
    await v.unmount();
  }
});

test("leaving setup owes a skip only while the owner was asked and nothing waits", () => {
  const { mod, useLearning } = question();
  assert.equal(mod.owesAnswer(), true);
  useLearning.setState({ queue: [shared.setupIntent("no")] });
  assert.equal(mod.owesAnswer(), false);
  assert.equal(question({ member: true }).mod.owesAnswer(), false);
});
