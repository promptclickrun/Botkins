// Run by router-keep.test.mjs in its own process, with BOTKINS_ROUTER_POLICY_DIR set to a policy folder whose Balanced
// table has `keep.skipDecision: false`. Sends a turn and a short follow-up through a real Workspace and prints how many
// decision calls ran and which rules fired, as JSON.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../starter.mjs";
import { LEVELS, routerChoice } from "../../desktop/router.mjs";

const dir = mkdtempSync(join(tmpdir(), "botkins-keep-off-"));
const make = (id, config) => {
  const handlers = new Set();
  const session = {
    sessionId: id,
    rpc: { model: { switchTo: async (args) => ({ modelId: args.modelId }) } },
    on: (fn) => (handlers.add(fn), () => handlers.delete(fn)),
    emit: (event) => handlers.forEach((fn) => fn(event)),
    abort: async () => {},
    disconnect: async () => {},
    async send() {
      const messageId = id + ":" + Math.random();
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: "answer from " + config?.model } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  return session;
};
try {
  const ws = new Workspace(join(dir, "data"), async () => ({
    createSession: async (config) => make(config.sessionId, config),
    resumeSession: async (id, config) => make(id, config),
    deleteSession: async () => {},
    listModels: async () => [
      { id: "small-1", name: "Small", supportedReasoningEfforts: ["low", "medium"] },
      { id: "mid-1", name: "Mid", supportedReasoningEfforts: ["low", "medium"] },
    ],
  }), () => {});
  ws.state.settings.model = { model: "mid-1", provider: "copilot" };
  let calls = 0;
  ws.coordinator.fetch = async () => {
    calls++;
    const answers = {
      tier: { type: "choice", choice: "balanced", probabilities: { fast: 0.1, balanced: 0.85, frontier: 0.05 } },
      reasoning: { noul: 0.1 }, code: { noul: 0.1 }, debugging: { noul: 0.05 }, tools: { noul: 0.1 }, complexity: { noul: 0.1 },
    };
    return { ok: true, status: 200, json: async () => ({ answers, usage: { input_tokens: 100, output_tokens: 4 } }) };
  };
  ws.coordinator.decisionEndpoint = () => ({ url: "https://openrouter.ai/api/alpha/decisions", headers: { authorization: "Bearer k" }, secrets: [] });
  ws.state.settings.decisionModel = { provider: "openrouter", model: "microsoft/microsoft-decision-1.1" };
  await ws.setRouter({ enabled: true, pool: [{ provider: "copilot", model: "small-1", tier: "fast" }, { provider: "copilot", model: "mid-1", tier: "balanced" }] });
  const chat = ws.createChat("pip");
  await ws.setModel("chat", chat, routerChoice("balanced"));
  for (const text of ["explain closures", "and in python?"]) {
    await ws.send(chat, text);
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setImmediate(r));
      await Promise.all([...ws.active.values()].map((task) => task.done?.catch(() => {})));
    }
  }
  const rules = ws.state.runs.filter((r) => r.chatId === chat).sort((a, b) => a.time - b.time).map((r) => r.router?.rule);
  process.stdout.write(JSON.stringify({ skipDecision: LEVELS.balanced.keep.skipDecision, calls, rules }));
  await ws.close?.();
} finally {
  rmSync(dir, { recursive: true, force: true });
}
process.exit(0);
