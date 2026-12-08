// Run by router-policy-table.test.mjs in its own process, with BOTKINS_ROUTER_POLICY_DIR set to a policy folder
// whose Balanced Critique rule names `root: "frontier"` and its own review and parent efforts. It sends one long,
// verifiable turn through a real Workspace and prints what the router did as JSON: which model the parent ran on,
// with what effort, and which efforts the workers ran at.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../starter.mjs";
import { LEVELS, routerChoice } from "../../desktop/router.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-rule-root-"));
const sent = [];
const make = (id, config) => {
  const handlers = new Set();
  const session = {
    sessionId: id,
    rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
    on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
    emit: (event) => handlers.forEach((fn) => fn(event)),
    abort: async () => {},
    disconnect: async () => {},
    async send({ prompt }) {
      sent.push({ model: config?.model, effort: config?.reasoningEffort, prompt });
      // The root edits a file, so its critics have a diff to read.
      if (!/independent code critic|strict reviewer scoring|Subagent:/.test(prompt) && config?.workingDirectory && existsSync(join(config.workingDirectory, "billing.js"))) writeFileSync(join(config.workingDirectory, "billing.js"), "changed\n");
      const messageId = id + ":" + sent.length;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      const reply = /independent code critic/.test(prompt) ? "Check the edge case." : "answer from " + config?.model;
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: reply } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  return session;
};
const client = async () => ({
  createSession: async (config) => make(config.sessionId, config),
  resumeSession: async (id, config) => make(id, config),
  deleteSession: async () => {},
  listModels: async () => [
    { id: "small-1", name: "Small", supportedReasoningEfforts: ["low", "medium", "high"] },
    { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium", "high"] },
    { id: "big-1", name: "Big", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
    { id: "rev-1", name: "Rev", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
  ],
});
try {
  const ws = new Workspace(join(dir, "data"), client, () => {});
  ws.state.settings.model = { model: "mid-1", provider: "copilot" };
  ws.coordinator.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    const out = body.questions.accept
      ? { answers: { accept: { noul: 0.2 } } }
      : {
          answers: {
            tier: { type: "choice", choice: "frontier", probabilities: { fast: 0, balanced: 0.05, frontier: 0.95 } },
            reasoning: { noul: 0.9 }, code: { noul: 0.95 }, debugging: { noul: 0.1 }, tools: { noul: 0.9 }, complexity: { noul: 0.95 },
          },
        };
    return { ok: true, status: 200, json: async () => out };
  };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer k" }, secrets: [] });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({
    enabled: true,
    pool: [
      { provider: "copilot", model: "mid-1", tier: "balanced" },
      { provider: "copilot", model: "big-1", tier: "frontier" },
      { provider: "copilot", model: "rev-1", tier: "reviewer" },
    ],
  });
  await ws.setModel("global", null, routerChoice("balanced"));
  const repo = join(dir, "repo");
  mkdirSync(repo);
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgSign=false", ...a]);
  g("init", "-q");
  writeFileSync(join(repo, "billing.js"), "x\n");
  g("add", "-A");
  g("commit", "-qm", "i");
  const chatId = ws.createChat("pip");
  ws.chat(chatId).projectId = ws.projects.create({ name: "Billing", folder: repo });
  await ws.send(chatId, "refactor the billing module across files and fix the tests");
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setImmediate(r));
    await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
  }
  const run = ws.state.runs.find((r) => r.chatId === chatId);
  const parent = sent.find((s) => !/Subagent:|independent code critic|strict reviewer scoring|independent critics reviewed/.test(s.prompt));
  process.stdout.write(
    JSON.stringify({
      policyVersion: LEVELS.balanced.version,
      trace: { rule: run.router.rule, policyVersion: run.router.policyVersion, pattern: run.router.pattern, boundary: run.router.boundary, parent: run.router.parent },
      workers: (run.router.workers ?? []).map((w) => ({ role: w.role, model: w.model, effort: w.reasoningEffort })),
      parentSent: parent && { model: parent.model, effort: parent.effort },
    }),
  );
  await ws.close?.();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
