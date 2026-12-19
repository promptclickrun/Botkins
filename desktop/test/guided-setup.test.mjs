// Guided first launch (src/shared/guidedSetup.ts): a usable chat model, provider problems, where the
// phone goes after device access, and design B's access groups.
import test from "node:test";
import assert from "node:assert/strict";
import { ACCESS_GROUPS, afterAccess, chatReadiness, groupSources, isChatModel, setupProblem } from "../src/shared/guidedSetup.ts";

const on = (id, extra = {}) => ({ id, enabled: true, connected: true, installed: true, ...extra });
const model = (id, provider, extra = {}) => ({ id, provider, available: true, ...extra });

test("only a listed, available chat model counts, never a router, decision or realtime entry", () => {
  assert.equal(isChatModel(model("gpt-5.5", "codex")), true);
  assert.equal(isChatModel(model("gpt-5.5", "codex", { available: false })), false);
  assert.equal(isChatModel(model("auto", "botkins-router")), false);
  assert.equal(isChatModel(model("systemone-decisions", "foundry")), false);
  assert.equal(isChatModel(model("gpt-realtime", "openai-api")), false);
  assert.equal(isChatModel(model("live", "openai-api", { computerDuplex: true })), false);
});

test("readiness waits for both lists and never treats a saved key as a model", () => {
  assert.deepEqual(chatReadiness(undefined, []), { state: "loading" });
  assert.deepEqual(chatReadiness([on("openrouter")], undefined), { state: "loading" });
  // Connected (a key is saved) but the computer lists nothing to chat with.
  assert.deepEqual(chatReadiness([on("openrouter")], []), { state: "no-models", provider: "openrouter" });
  assert.deepEqual(chatReadiness([on("openrouter")], [model("x/decision-1", "openrouter")]), { state: "no-models", provider: "openrouter" });
  assert.deepEqual(chatReadiness([on("openrouter")], [model("anthropic/claude", "openrouter")]), { state: "ready", provider: "openrouter", models: 1 });
});

test("readiness for the selected provider is not hidden behind another provider's models", () => {
  const providers = [on("codex"), on("openai-api")];
  const models = [model("gpt-5.5", "codex")];
  assert.equal(chatReadiness(providers, models).state, "ready");
  assert.deepEqual(chatReadiness(providers, models, "openai-api"), { state: "no-models", provider: "openai-api" });
  assert.deepEqual(chatReadiness([on("claude", { connected: false })], [], "claude"), { state: "no-provider" });
  assert.deepEqual(chatReadiness([{ ...on("claude"), enabled: false }], [], "claude"), { state: "no-provider" });
  assert.deepEqual(chatReadiness([on("claude", { starting: true })], [], "claude"), { state: "starting", provider: "claude" });
  assert.deepEqual(chatReadiness([on("claude", { error: "boom" })], [], "claude"), { state: "failed", provider: "claude", error: "boom" });
});

test("readiness without a provider reports starting, then failures, then nothing", () => {
  assert.deepEqual(chatReadiness([on("claude", { connected: false, starting: true })], []), { state: "starting", provider: "claude" });
  assert.deepEqual(chatReadiness([on("claude", { connected: false, error: "x" })], []), { state: "failed", provider: "claude", error: "x" });
  assert.deepEqual(chatReadiness([], []), { state: "no-provider" });
});

test("provider problems are classified without echoing secrets", () => {
  assert.equal(setupProblem("Sign-in was cancelled"), "cancelled");
  assert.equal(setupProblem("403 Forbidden: no Copilot subscription"), "entitlement");
  assert.equal(setupProblem("connect ECONNREFUSED 127.0.0.1:11434"), "unreachable");
  assert.equal(setupProblem("401 Unauthorized: invalid api key sk-abc"), "auth");
  assert.equal(setupProblem("The server returned no models"), "no-models");
  assert.equal(setupProblem("weird"), "other");
});

const readyState = { state: "ready", provider: "codex", models: 2 };
const none = { state: "no-provider" };

test("after access: any visible bot goes home, even while another computer loads", () => {
  assert.deepEqual(afterAccess({ status: "partial", bots: 2, canCreate: true, owner: true, ready: readyState }), { to: "home", repair: false });
  // Existing bots with a broken provider: home, with a repair prompt for the owner only.
  assert.deepEqual(afterAccess({ status: "live", bots: 1, canCreate: true, owner: true, ready: none }), { to: "home", repair: true });
  assert.deepEqual(afterAccess({ status: "live", bots: 1, canCreate: false, owner: false, ready: none }), { to: "home", repair: false });
});

test("after access: an empty list is never assumed before the sync and role are known", () => {
  assert.deepEqual(afterAccess({ status: "unknown", bots: 0, canCreate: false, owner: true, ready: none }), { to: "wait", offline: false });
  assert.deepEqual(afterAccess({ status: "offline", bots: 0, canCreate: false, owner: true, ready: none }), { to: "wait", offline: true });
  assert.deepEqual(afterAccess({ status: "partial", bots: 0, canCreate: true, owner: true, ready: none }), { to: "wait", offline: false });
});

test("after access: no bots and no rights is a quiet home; creation offers the first bot", () => {
  assert.deepEqual(afterAccess({ status: "live", bots: 0, canCreate: false, owner: false, ready: none }), { to: "empty-home" });
  assert.deepEqual(afterAccess({ status: "live", bots: 0, canCreate: true, owner: true, ready: readyState }), { to: "first-bot", provider: false });
  assert.deepEqual(afterAccess({ status: "live", bots: 0, canCreate: true, owner: true, ready: none }), { to: "first-bot", provider: true });
  // A member who may create bots never sees the owner's provider setup.
  assert.deepEqual(afterAccess({ status: "live", bots: 0, canCreate: true, owner: false, ready: none }), { to: "first-bot", provider: false });
  // Unknown readiness doesn't push provider setup.
  assert.deepEqual(afterAccess({ status: "live", bots: 0, canCreate: true, owner: true, ready: { state: "loading" } }), { to: "first-bot", provider: false });
});

test("design B groups keep their order and drop what this phone can't offer", () => {
  assert.deepEqual(ACCESS_GROUPS.map((g) => g.title), ["Planning & people", "Personal data & media", "Actions on this phone"]);
  // Android: no Apple sources, no Music, no Messages.
  const android = groupSources(["alarms", "calendar", "contacts", "health", "location", "photos", "mail"]);
  assert.deepEqual(android.map((g) => [g.id, g.sources]), [
    ["planning", ["calendar", "contacts", "alarms"]],
    ["personal", ["location", "photos", "health"]],
    ["actions", ["mail"]],
  ]);
  assert.deepEqual(groupSources([]), []);
  // Every phone source has a group.
  const all = ["alarms", "calendar", "reminders", "homekit", "contacts", "health", "location", "photos", "music", "mail", "messages"];
  assert.equal(groupSources(all).flatMap((g) => g.sources).length, all.length);
});

test("phone-finished setup needs a bot and a listed chat model, never a connected flag alone", async () => {
  const { phoneFinishedSetup } = await import("../src/shared/guidedSetup.ts");
  const providers = [on("codex")];
  const base = { onboarded: false, remote: false, bots: 1, providers };
  assert.equal(phoneFinishedSetup({ ...base, models: [] }), false, "connected with no models");
  assert.equal(phoneFinishedSetup({ ...base, models: undefined }), false, "models unknown");
  assert.equal(phoneFinishedSetup({ ...base, models: [model("gpt-5.5", "codex")] }), true);
  assert.equal(phoneFinishedSetup({ ...base, bots: 0, models: [model("gpt-5.5", "codex")] }), false);
  // Never hijacks a workspace that is set up already, or another computer in use.
  assert.equal(phoneFinishedSetup({ ...base, onboarded: true, models: [model("gpt-5.5", "codex")] }), false);
  assert.equal(phoneFinishedSetup({ ...base, remote: true, models: [model("gpt-5.5", "codex")] }), false);
});
