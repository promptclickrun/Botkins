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
import { decide, decisionEndpoint, routingQuestions, routingState, routingVerdict, SENSITIVITY, WAKE_QUESTIONS, WAKE_SKIP, wakeState } from "../desktop/decisions.mjs";

const { values } = parseArgs({ options: { data: { type: "string" }, "key-file": { type: "string" }, model: { type: "string", default: "microsoft/microsoft-decision-1.1" } } });
if (!values.data) throw new Error("Give --data <botkins data dir>.");
const keys = await openKeyStore({ dataDir: values.data, source: values["key-file"] ? "file" : "auto", keyFile: values["key-file"], env: process.env });
const vault = new Vault(values.data, keys);
const key = vault.get(keyVaultId("openrouter")) ?? vault.get("terminal-provider-openrouter");
if (!key) throw new Error("No OpenRouter key in this vault.");
const endpoint = decisionEndpoint("openrouter", { baseUrl: "https://openrouter.ai/api/v1", headers: { authorization: "Bearer " + key }, secrets: [key] });

const project = { name: "Botkins", brief: { text: "Botkins: AI agents for life and work. Desktop (Electron), mobile (Expo) and a relay. Ship small PRs with tests; security reviews before merge." } };
const coordinator = { id: "alfie", name: "Alfie", role: "Head of Orchestration" };
const bots = [
  { id: "glory", name: "Glory", role: "Coding partner: writes and fixes code, opens pull requests, runs tests." },
  { id: "sentinel", name: "Sentinel", role: "Security and vulnerability reviewer calibrated for agentic apps." },
  { id: "proof", name: "Proof", role: "Editor and proofreader that keeps your voice." },
  { id: "bigbob", name: "Big Bob", role: "Code reviewer for diffs and pull requests: bugs, security, missing tests." },
  { id: "chirp", name: "Chirp", role: "Writes social posts in your voice." },
];
const cases = [
  ["Fix the failing tsc error in desktop/src/Settings.tsx and open a PR", "glory"],
  ["Audit the new relay auth flow for token leakage and prompt injection risks", "sentinel"],
  ["Proofread this paragraph for the release notes: 'Botkins now route's messages faster then before.'", "proof"],
  ["Plan the 0.18 release: split it into tasks for the team, sequence them, and track progress", "alfie"],
  ["What's the status of everything in this project?", "alfie"],
  ["Write three tweets announcing decision-model routing", "chirp"],
];
const threshold = SENSITIVITY.conservative;
const rows = [];
let correct = 0;
for (const [message, expected] of cases) {
  const state = routingState({ project, bots, coordinator, recent: [{ from: "Person", text: "Morning team." }], message });
  const r = await decide({ endpoint, model: values.model, state, questions: routingQuestions({ bots, coordinator }) });
  const verdict = routingVerdict(r.answers, { coordinatorId: "alfie", threshold });
  const top = Object.entries(r.answers.agent.probabilities).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([id, p]) => (id === "coordinator" ? "alfie" : id) + " " + (p * 100).toFixed(1) + "%");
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
  console.log("wake " + label + ": needs coordinator " + (needs * 100).toFixed(1) + "% -> " + (1 - needs >= WAKE_SKIP ? "skip wake" : "wake") + " · " + r.latencyMs + " ms");
}
console.log("routing accuracy " + correct + "/" + cases.length + " at the Conservative threshold (" + threshold + "), model " + values.model);
