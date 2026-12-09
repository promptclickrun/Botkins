// Exercise the bundled native runtime against a disposable account. GitHub account lookups
// go to loopback and the runtime cannot touch the user's keychain, home or CLI sign-in.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { CopilotClient, RuntimeConnection } from "@microsoft/copilot-sdk";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { tempDir } from "./fake-copilot.mjs";

test("the native SDK can disconnect one Botkins host while its saved Copilot account still exists", async (t) => {
  const home = tempDir(t);
  const api = createServer((request, response) => {
    if (request.url !== "/copilot_internal/user") {
      response.writeHead(404).end();
      return;
    }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ login: "fixture", id: 101, copilot_plan: "free", chat_enabled: true }));
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    api.closeAllConnections();
    return new Promise((resolve) => api.close(resolve));
  });
  const endpoint = "http://127.0.0.1:" + api.address().port;
  const env = {
    HOME: home, USERPROFILE: home, PATH: "", COPILOT_DISABLE_KEYTAR: "1",
    COPILOT_DEBUG_GITHUB_API_URL: endpoint, COPILOT_API_URL: endpoint,
    ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
  };
  writeFileSync(join(home, "settings.json"), JSON.stringify({ storeTokenPlaintext: true }), { mode: 0o600 });
  const sdk = {
    CopilotClient,
    RuntimeConnection: {
      forSpawnedStdio: (options) => RuntimeConnection.forSpawnedStdio({ ...options, env }),
    },
  };
  const host = () => {
    const provider = new CopilotProvider({ baseDirectory: home, workingDirectory: home, sdk });
    provider.inProcess = () => false;
    t.after(() => provider.stop());
    return provider;
  };
  const seed = host();
  const client = await seed.client();
  const saved = await client.rpc.account.login({ host: "https://github.com", login: "fixture", token: "gho_invalidBotkinsFixture" });
  assert.equal(saved.storedInVault, true);
  await seed.stop();

  const active = host();
  assert.equal((await active.status()).account, "fixture");
  await active.disconnectAccount();
  assert.equal((await active.status()).connected, false);
  await active.stop();

  const restarted = host();
  assert.equal((await restarted.status()).connected, false);
  // A normal SDK consumer still sees the saved account. Disconnect is local to Botkins.
  await restarted.stop();
  const other = new CopilotClient({ mode: "coding-agent", runtime: RuntimeConnection.forSpawnedStdio({ baseDirectory: home, workingDirectory: home, env }) });
  try {
    await other.start();
    assert.equal((await other.getAuthStatus()).login, "fixture");
  } finally {
    await other.stop();
  }

  const approved = { host: "https://github.com", login: "fixture" };
  await assert.rejects(restarted.resumeApprovedAccount({ ...approved, login: "different-user" }), /approved account/);
  assert.equal((await restarted.status()).connected, false);
  await restarted.resumeApprovedAccount(approved);
  assert.equal((await restarted.status()).account, "fixture");
  await restarted.stop();
  assert.equal((await host().status()).account, "fixture");
});

test("the bundled Copilot runtime exposes xhigh, defaultEffort and tools on Gemini 4 Neon and accepts switching to xhigh", async (t) => {
  const home = tempDir(t);
  const metaModels = ["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon", "gemini-4-argon"].map((id) => ({
    id,
    name: id,
    object: "model",
    version: id,
    model_picker_enabled: true,
    policy: { state: "enabled", terms: "" },
    capabilities: {
      family: id,
      type: "chat",
      limits: { max_context_window_tokens: 200000, max_output_tokens: 32000, max_prompt_tokens: 128000 },
      supports: { tool_calls: true, streaming: true, vision: true, reasoning_effort: ["low", "medium", "high", "xhigh"] },
    },
  }));
  const api = createServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/meta") {
      response.end(JSON.stringify({ models: { data: metaModels } }));
      return;
    }
    response.writeHead(404).end("{}");
  });
  await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    api.closeAllConnections();
    return new Promise((resolve) => api.close(resolve));
  });
  const endpoint = "http://127.0.0.1:" + api.address().port;
  const env = {
    HOME: home, USERPROFILE: home, PATH: "", COPILOT_DISABLE_KEYTAR: "1",
    COPILOT_DEBUG_GITHUB_API_URL: endpoint, COPILOT_API_URL: endpoint,
    GITHUB_TOKEN: "gho_invalidBotkinsFixture",
    ...(process.platform === "win32" && { SystemRoot: process.env.SystemRoot }),
  };
  const sdk = {
    CopilotClient,
    RuntimeConnection: {
      forSpawnedStdio: (options) => RuntimeConnection.forSpawnedStdio({ ...options, env }),
    },
  };
  const provider = new CopilotProvider({ baseDirectory: home, workingDirectory: home, sdk });
  provider.inProcess = () => false;
  t.after(() => provider.stop());

  const catalog = await provider.models();
  const byId = new Map(catalog.map((m) => [m.id, m]));
  for (const id of ["gemini-4-neon", "gemini-4-hydrogen"]) {
    const model = byId.get(id);
    assert.deepEqual(model?.efforts, ["low", "medium", "high", "xhigh"], id);
    assert.equal(model?.defaultEffort, "medium", id);
    assert.equal(model?.tools, true, id);
  }
  for (const id of ["gemini-4-carbon", "gemini-4-argon"]) {
    assert.deepEqual(byId.get(id)?.efforts, ["low", "medium", "high"], id);
  }

  const session = await provider.openSession({
    sessionId: "neon-xhigh-" + Date.now(),
    folder: home,
    model: { model: "gemini-4-neon", reasoningEffort: "high" },
    approval: "ask",
    instructions: "",
    tools: [],
  });
  t.after(() => session.close({ discard: true }));
  await session.switchModel({ model: "gemini-4-neon", reasoningEffort: "xhigh" });
  assert.deepEqual(await session.currentModel(), { model: "gemini-4-neon", reasoningEffort: "xhigh" });
});
