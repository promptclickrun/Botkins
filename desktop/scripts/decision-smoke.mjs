// Live smoke test of decision-model routing ("decision-routing-v1") against a real decision model.
//
//   node scripts/decision-smoke.mjs --data <botkins data dir> [--key-file <host.key>] [--model microsoft/microsoft-decision-1.1]
//
// It opens the data folder's vault the way the service does (desktop/host/keystore.mjs), reads the OpenRouter key
// there and sends it only in the request's header. It asks Botkins' own routing questions (desktop/decisions.mjs)
// about realistic project messages and one result-card wake, and prints each verdict, its probabilities and the
// latency. The key is never printed. Each run costs a few thousandths of a cent on the person's OpenRouter key.
import { parseArgs } from "node:util";
import { openKeyStore } from "../desktop/host/keystore.mjs";
import { Vault } from "../desktop/vault.mjs";
import { keyVaultId } from "../desktop/providers/keyed/index.mjs";
import { decide, decisionEndpoint, gateQuestions, gateState, routingQuestions, routingState, routingVerdict, SENSITIVITY, WAKE_QUESTIONS, WAKE_SKIP, wakeState } from "../desktop/decisions.mjs";
import { avoidedTurn, decisionCall, decisionSummary } from "../desktop/decision-savings.mjs";
import { GATE_SKIP } from "../desktop/workflows.mjs";

const { values } = parseArgs({ options: { data: { type: "string" }, "key-file": { type: "string" }, model: { type: "string", default: "microsoft/microsoft-decision-1.1" }, frontier: { type: "string", default: "claude-sonnet-4-5" } } });
if (!values.data) throw new Error("Give --data <botkins data dir>.");
const keys = await openKeyStore({ dataDir: values.data, source: values["key-file"] ? "file" : "auto", keyFile: values["key-file"], env: process.env });
const vault = new Vault(values.data, keys);
const key = vault.get(keyVaultId("openrouter")) ?? vault.get("terminal-provider-openrouter");
if (!key) throw new Error("No OpenRouter key in this vault.");
const endpoint = decisionEndpoint("openrouter", { baseUrl: "https://openrouter.ai/api/v1", headers: { authorization: "Bearer " + key }, secrets: [key] });

const project = { name: "Demo Project", brief: { text: "Desktop, mobile, and backend relay app. Ship small PRs with tests; security reviews before merge." } };
const coordinator = { id: "coord", name: "Coordinator", role: "Head of Orchestration" };
const bots = [
  { id: "coder", name: "Coder", role: "Coding partner: writes and fixes code, opens pull requests, runs tests." },
  { id: "reviewer", name: "Security", role: "Security and vulnerability reviewer calibrated for agentic apps." },
  { id: "editor", name: "Editor", role: "Editor and proofreader that keeps your voice." },
  { id: "diff", name: "DiffCheck", role: "Code reviewer for diffs and pull requests: bugs, security, missing tests." },
  { id: "social", name: "Social", role: "Writes social posts in your voice." },
];
const cases = [
  ["Fix the failing tsc error in desktop/src/Settings.tsx and open a PR", "coder"],
  ["Audit the new relay auth flow for token leakage and prompt injection risks", "reviewer"],
  ["Proofread this paragraph for the release notes: 'The app now route's messages faster then before.'", "editor"],
  ["Plan the 0.18 release: split it into tasks for the team, sequence them, and track progress", "coord"],
  ["What's the status of everything in this project?", "coord"],
  ["Write three tweets announcing decision-model routing", "social"],
];
const threshold = SENSITIVITY.conservative;
// Savings ("decision-savings-v1"): each call priced and, when it skips a frontier turn, its estimated saving against a
// conservative turn of the --frontier model (no observed history in a smoke test).
const calls = [];
const avoided = avoidedTurn([], { match: () => false, model: values.frontier });
const keep = (r, kind, skipped) => calls.push(decisionCall({ provider: "openrouter", model: values.model, kind, input: r.usage.input, output: r.usage.output, cost: r.usage.cost, latencyMs: r.latencyMs }, { avoided: skipped ? avoided : null }));
const rows = [];
let correct = 0;
for (const [message, expected] of cases) {
  const state = routingState({ project, bots, coordinator, recent: [{ from: "Person", text: "Morning team." }], message });
  const r = await decide({ endpoint, model: values.model, state, questions: routingQuestions({ bots, coordinator }) });
  const verdict = routingVerdict(r.answers, { coordinatorId: "coord", threshold });
  const top = Object.entries(r.answers.agent.probabilities).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, p]) => (id === "coordinator" ? "coord" : id) + " " + (p * 100).toFixed(1) + "%");
  keep(r, "route", verdict.specialist);
  const ok = verdict.botId === expected;
  if (ok) correct++;
  rows.push({ message: message.slice(0, 60), expected, routed: verdict.botId, reason: verdict.reason, planning: (r.answers.needs_planning.p * 100).toFixed(0) + "%", top: top.join(", "), latencyMs: r.latencyMs, tokens: r.usage.input, cost: r.usage.cost, ok });
}
console.table(rows);
// A result-card wake: routine progress (should stay silent) and a review that needs the coordinator.
for (const [label, cards] of [
  ["routine progress", [{ kind: "thread", state: "started", title: "Research competitors", summary: "Started." }]],
  ["ready for review", [{ kind: "task", state: "review", title: "Decision routing PR #690", summary: "Implementation done, tests pass, waiting for review and merge." }]],
]) {
  const r = await decide({ endpoint, model: values.model, state: wakeState({ project, cards }), questions: WAKE_QUESTIONS });
  const needs = r.answers.needs_coordinator.p;
  keep(r, "wake", 1 - needs >= WAKE_SKIP);
  console.log("wake " + label + ": needs coordinator " + (needs * 100).toFixed(1) + "% -> " + (1 - needs >= WAKE_SKIP ? "skip wake" : "wake") + " · " + r.latencyMs + " ms");
}
console.log("routing accuracy " + correct + "/" + cases.length + " at the Conservative threshold (" + threshold + "), model " + values.model);
// A Workflow Agent step's decision gate: a duplicate newsletter (should skip) and a real crash report (should run).
for (const [label, inputs] of [
  ["newsletter", { subject: "Weekly newsletter #212", body: "Our top stories this week. Unsubscribe anytime." }],
  ["crash report", { subject: "App crashes on launch after 0.17.48", body: "Since the update the iOS app crashes at the splash screen. Stack trace attached." }],
]) {
  const r = await decide({ endpoint, model: values.model, state: gateState({ workflow: "Inbox triage", step: "Fix bug", prompt: "Reproduce and fix the bug described in the email, then open a PR.", inputs }), questions: gateQuestions("Is this a real bug report for our app?") });
  const needs = r.answers.needs_step.p;
  const skip = 1 - needs >= GATE_SKIP;
  keep(r, "workflow", skip);
  console.log("workflow gate " + label + ": needs step " + (needs * 100).toFixed(1) + "% -> " + (skip ? "skip step" : "run step") + " · " + r.usage.input + " tokens · " + r.latencyMs + " ms");
}
const s = decisionSummary(calls);
const usd = (v) => (v === null || v === undefined ? "–" : "$" + v.toFixed(6));
console.log("avoided turn baseline: " + avoided.tokens + " tokens, " + usd(avoided.apiCost) + " on " + values.frontier + " (" + avoided.basis + ")");
for (const [name, side] of [["total", s], ["coordinator", s.bySurface.coordinator], ["workflow", s.bySurface.workflow]])
  console.log(name + ": " + side.calls + " calls, " + side.input + " in / " + side.output + " out, decision API price " + usd(side.apiPriced ? side.apiCost : null) + ", " + side.avoided + " turns avoided, est. " + side.routingSavedTokens + " tokens and " + usd(side.savedPriced ? side.routingSavedUsd : null) + " saved");
