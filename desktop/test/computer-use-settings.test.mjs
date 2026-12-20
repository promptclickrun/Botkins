import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { workspace as commands } from "../cli/commands/workspace.mjs";
import { COMPUTER_USE_MODEL_CAP } from "../desktop/link/settings-sync.mjs";
import { linkCapabilities } from "../desktop/runtime.mjs";
import { routeUnifiedCall } from "../desktop/unified-hosts.mjs";
import { readWorkspace } from "../desktop/workspace-file.mjs";
import { Workspace } from "../desktop/workspace.mjs";
import { readPersistedWorkspace } from "./starter.mjs";

const choice = { model: "vision-model", provider: "copilot", source: "vision", reasoningEffort: "low" };
const decision = { provider: "openai-api", model: "example/decision" };

function fixture(t, storage) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-computer-use-settings-"));
  const noNetwork = async () => { throw new Error("Unexpected request in settings fixture"); };
  const ws = new Workspace(dir, noNetwork, () => {}, { storage, cliUpdateAutoCheck: false, fetch: noNetwork });
  t.after(async () => {
    ws.close();
    await ws.mcpClosed;
    rmSync(dir, { recursive: true, force: true });
  });
  const canceled = t.mock.fn();
  ws.computerUse.cancelSessions = canceled;
  return { ws, canceled };
}

test("computer-use model validates as a catalog choice, persists while off, and clears only with null", async (t) => {
  const { ws, canceled } = fixture(t, "json");
  const pinned = { id: choice.model, name: "Vision", provider: choice.provider, source: choice.source, available: true, efforts: ["low", "high"] };
  const chatModel = { model: "chat-model", provider: choice.provider };
  const chatEntry = { id: chatModel.model, name: "Chat", provider: chatModel.provider, available: true, efforts: [] };
  const alias = { ...pinned, id: "family-alias", resolvedModel: pinned.id };
  ws.models = async (options) => options?.computerUse ? [pinned, chatEntry] : [chatEntry];

  await assert.rejects(ws.setModel("computerUse", null, { model: "router", provider: "botkins-router" }), /Router/);
  await assert.rejects(ws.setModel("computerUse", null, { ...choice, reasoningEffort: "medium" }), /thinking level/);
  await ws.setModel("computerUse", null, choice);
  await ws.setModel("computerUse", null, { ...choice });
  assert.equal(canceled.mock.callCount(), 1);
  assert.deepEqual(ws.snapshot().settings.computerUseModel, choice);
  assert.deepEqual(readWorkspace(ws.file).settings.computerUseModel, choice);
  assert.deepEqual(await ws.resolveComputerUseModel(chatModel), choice);

  ws.models = async () => [{ ...pinned, available: false }, chatEntry];
  await assert.rejects(ws.setModel("computerUse", null, choice), /unavailable/);
  await assert.rejects(ws.resolveComputerUseModel(chatModel), /unavailable/);
  ws.models = async () => [alias, { ...pinned, provider: "other" }, chatEntry];
  await assert.rejects(ws.resolveComputerUseModel(chatModel), /unavailable/);
  assert.deepEqual(ws.snapshot().settings.computerUseModel, choice);
  await assert.rejects(ws.setModel("computerUse", null, undefined), /clear it with null/);
  await ws.setModel("computerUse", null, null);
  assert.ok(!Object.hasOwn(readWorkspace(ws.file).settings, "computerUseModel"));
  assert.deepEqual(await ws.resolveComputerUseModel(chatModel), chatModel);
  assert.equal(canceled.mock.callCount(), 2);
});

test("avatar model is a regular catalog choice, persists, clears to Automatic and never goes through preferences", async (t) => {
  const { ws, canceled } = fixture(t, "json");
  const fast = { model: "fast-model", provider: "copilot", source: "fast", reasoningEffort: "low" };
  const entry = { id: fast.model, name: "Fast", provider: fast.provider, source: fast.source, available: true, efforts: ["low", "high"] };
  const visionOnly = { id: "vision-only", name: "Vision", provider: "copilot", available: true, efforts: [] };
  ws.models = async (options) => options?.computerUse ? [entry, visionOnly] : [entry];

  await assert.rejects(ws.setModel("avatar", null, { model: "router", provider: "botkins-router" }), /Router/);
  await assert.rejects(ws.setModel("avatar", null, { model: "router" }), /Router/);
  await assert.rejects(ws.setModel("avatar", null, { model: "vision-only", provider: "copilot" }), /unavailable/);
  await assert.rejects(ws.setModel("avatar", null, { ...fast, reasoningEffort: "medium" }), /thinking level/);
  await assert.rejects(ws.setModel("avatar", null, undefined), /clear it with null/);
  await assert.rejects(ws.setModel("avatar", "bot", fast), /clear it with null/);
  await assert.rejects(ws.setModel("avatar", null, fast, "fast"), /fast mode/);
  assert.throws(() => ws.setPreferences({ avatarModel: fast }), /Unknown setting/);

  await ws.setModel("avatar", null, { ...fast, extra: "dropped" });
  assert.deepEqual(ws.snapshot().settings.avatarModel, fast);
  assert.deepEqual(readWorkspace(ws.file).settings.avatarModel, fast);
  assert.equal(ws.state.settings.model?.model === fast.model, false, "the chat default is untouched");
  assert.equal(canceled.mock.callCount(), 0);

  await ws.setModel("avatar", null, null);
  assert.ok(!Object.hasOwn(ws.snapshot().settings, "avatarModel"));
  assert.ok(!Object.hasOwn(readWorkspace(ws.file).settings, "avatarModel"));
});

test("a saved avatar model keeps only a choice's fields when read", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-avatar-model-file-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "workspace.json");
  writeFileSync(file, JSON.stringify({ settings: { avatarModel: { model: "m", provider: "p", source: "s", reasoningEffort: "low", fastMode: "fast", prompt: "x" } }, bots: [], chats: [] }));
  assert.deepEqual(readWorkspace(file, { dryRun: true }).settings.avatarModel, { model: "m", provider: "p", source: "s", reasoningEffort: "low" });
});

test("live settings check both prerequisites atomically and cancel only on effective changes", async (t) => {
  const { ws, canceled } = fixture(t, "sqlite");
  let connected = true;
  let enabled = true;
  let baseUrl = "https://example.invalid/api/v1";
  ws.providers.enabled = () => enabled ? [{ id: decision.provider, connection: () => connected ? { baseUrl } : null }] : [];
  assert.equal(ws.snapshot().settings.realtimeComputerUse, false);
  assert.throws(() => ws.setPreferences({ realtimeComputerUse: true }), /Turn on Computer use/);
  assert.throws(() => ws.setPreferences({ computerUse: true, realtimeComputerUse: true }), /Choose a Decision model/);
  assert.equal(ws.snapshot().settings.computerUse, false);
  assert.throws(() => ws.setPreferences({ realtimeComputerUse: "true" }), /Choose on or off/);
  assert.equal(canceled.mock.callCount(), 0);

  await ws.setModel("decision", null, decision);
  for (const gate of ["provider off", "provider not set up"]) {
    enabled = gate !== "provider off";
    connected = false;
    assert.throws(() => ws.setPreferences({ computerUse: true, realtimeComputerUse: true }), /Switch on and set up openai-api/);
  }
  connected = true;
  baseUrl = "http://example.invalid/v1";
  assert.throws(() => ws.setPreferences({ computerUse: true, realtimeComputerUse: true }), /HTTPS or a loopback endpoint/);
  baseUrl = "http://127.0.0.1:8888/v1";
  ws.setPreferences({ computerUse: true, realtimeComputerUse: true });
  ws.setPreferences({ realtimeComputerUse: true });
  await ws.setModel("decision", null, { ...decision });
  assert.equal(readPersistedWorkspace(ws.dir).settings.realtimeComputerUse, true);
  assert.equal(canceled.mock.callCount(), 2);

  await ws.setModel("decision", null, { ...decision, model: "example/replacement" });
  assert.equal(ws.state.settings.realtimeComputerUse, true);
  ws.setPreferences({ computerUse: false });
  assert.equal(ws.state.settings.realtimeComputerUse, false);
  assert.equal(ws.state.settings.decisionModel.model, "example/replacement");
  ws.setPreferences({ computerUse: true, realtimeComputerUse: true });
  await ws.setModel("decision", null, null);
  assert.equal(readPersistedWorkspace(ws.dir).settings.realtimeComputerUse, false);
  assert.equal(ws.state.settings.computerUse, true);
  assert.equal(canceled.mock.callCount(), 6);
});

test("desktop keeps computer-use settings on the selected host and the terminal maps none to null", async () => {
  const settings = { settingsHost: "other", availableHostIds: ["other"] };
  const args = ["computerUse", null, { model: "rh~elsewhere~vision-model" }];
  assert.deepEqual(routeUnifiedCall("setModel", args, settings), { kind: "remote", hostId: "other", name: "setModel", args });
  assert.equal(routeUnifiedCall("setPreferences", [{ realtimeComputerUse: false }], { ...settings, availableHostIds: [] }).kind, "unavailable");
  assert.ok(!linkCapabilities(new Set(["setModel", "setPreferences"])).includes(COMPUTER_USE_MODEL_CAP));

  const calls = [];
  await commands.models.run({ args: [], options: { "computer-use": "none", json: true }, client: { call: async (...args) => { calls.push(args); return null; } }, print() {} });
  assert.deepEqual(calls, [["models.computerUse", null, undefined]]);
  await commands.models.run({ args: [], options: { "computer-use": "list" }, client: { call: async (...args) => { calls.push(args); return []; } }, print() {} });
  assert.deepEqual(calls.at(-1), ["models", { computerUse: true }]);

  // The Avatar generation model: "automatic" (or "none") maps to null, a model passes with its thinking level.
  for (const word of ["automatic", "none"]) {
    await commands.models.run({ args: [], options: { avatar: word, json: true }, client: { call: async (...args) => { calls.push(args); return null; } }, print() {} });
    assert.deepEqual(calls.at(-1), ["models.avatar", null, undefined]);
  }
  await commands.models.run({ args: [], options: { avatar: "copilot/fast-model", effort: "low", json: true }, client: { call: async (...args) => { calls.push(args); return null; } }, print() {} });
  assert.deepEqual(calls.at(-1), ["models.avatar", "copilot/fast-model", "low"]);
  await assert.rejects(commands.models.run({ args: [], options: { avatar: "automatic", effort: "low" }, client: {}, print() {} }), /not with automatic/);
  await assert.rejects(commands.models.run({ args: [], options: { avatar: "copilot/fast-model", subagents: "none" }, client: {}, print() {} }), /on its own/);
});
