import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import {
  modelMatchesQuery,
  readFoldedProviders,
  toggleProviderFold,
  writeFoldedProviders,
} from "../src/modelFold.ts";
import { levelIssue, pickModel, pickerWords, pickerTarget, pickerScopes, routerAllowed, pickerChange, favoriteKey, validSelection, cleanPicks, levelFrom, modelLine, olderModels, pickerFilters, planLine, quickPicks, rememberPick } from "../src/shared/modelPicker.ts";

describe("modelMatchesQuery", () => {
  const sample = {
    id: "claude-opus-5.5",
    name: "Claude Opus 5.5",
    providerName: "GitHub Copilot",
    group: "Anthropic",
    description: "Deep reasoning for complex edits",
  };

  it("matches across name, id, provider, group, and description case-insensitively", () => {
    assert.equal(modelMatchesQuery(sample, ""), true);
    assert.equal(modelMatchesQuery(sample, "   "), true);
    assert.equal(modelMatchesQuery(sample, "opus"), true);
    assert.equal(modelMatchesQuery(sample, "5.5"), true);
    assert.equal(modelMatchesQuery(sample, "COPILOT"), true);
    assert.equal(modelMatchesQuery(sample, "anthropic"), true);
    assert.equal(modelMatchesQuery(sample, "complex edits"), true);
    assert.equal(modelMatchesQuery(sample, "no-such-model"), false);
  });
});

describe("saved star helpers", () => {
  it("toggles one key without mutating the input array", () => {
    const initial = ["copilot"];
    const folded = toggleProviderFold(initial, "claude");
    assert.deepEqual(folded, ["copilot", "claude"]);
    assert.deepEqual(initial, ["copilot"]);
    assert.deepEqual(toggleProviderFold(folded, "copilot"), ["claude"]);
  });

  it("reads and writes folded providers safely across valid, corrupt, and failing storage", () => {
    const map = new Map();
    const storage = {
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => map.set(k, v),
    };
    assert.deepEqual(readFoldedProviders(storage, "k"), []);
    writeFoldedProviders(["copilot", "claude"], storage, "k");
    assert.deepEqual(readFoldedProviders(storage, "k"), ["copilot", "claude"]);

    map.set("k", JSON.stringify(["copilot", "", 42, "copilot", "claude", null]));
    assert.deepEqual(readFoldedProviders(storage, "k"), ["copilot", "claude"]);

    map.set("k", "{not-json");
    assert.deepEqual(readFoldedProviders(storage, "k"), []);
    map.set("k", JSON.stringify({ copilot: true }));
    assert.deepEqual(readFoldedProviders(storage, "k"), []);

    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("quota");
      },
    };
    assert.deepEqual(readFoldedProviders(throwing, "k"), []);
    assert.doesNotThrow(() => writeFoldedProviders(["copilot"], throwing, "k"));
  });
});

const settings = { model: { model: "base" }, routineModel: { model: "scheduled" }, fastMode: "fast" };
const bot = { id: "bot1", model: { model: "writer" }, fastMode: "off" };
const chat = { id: "c1", model: { model: "private" }, createdBy: "sam" };
const owner = { manage: true, chat: true, routine: true, member: false };

test("a refreshed catalog cannot submit a retired effort or Fast mode, but can clear a missing model", () => {
  const model = { available: true, efforts: ["low", "high"], fastModes: { ultrafast: "Priority" } };
  assert.equal(validSelection({ model: "x", reasoningEffort: "high" }, "ultrafast", model), true);
  assert.equal(validSelection({ model: "x", reasoningEffort: "medium" }, undefined, model), false);
  assert.equal(validSelection(null, "fast", model), false);
  assert.equal(validSelection({ model: "gone" }, undefined), false);
  assert.equal(validSelection(null, undefined), true);
});

test("composer destinations resolve their own overrides, including a routine chat", () => {
  const here = { settings, bot, chat, routineChat: true };
  assert.deepEqual(pickerScopes("chat", owner, here), ["chat"], "a chat's sheet edits that chat alone");
  const current = pickerTarget("chat", here);
  assert.deepEqual([current.id, current.saved, current.inherited, current.source, current.inheritedSpeed], ["c1", chat.model, settings.routineModel, "Routines default", "off"]);
  assert.deepEqual(pickerChange(current, null, undefined), { scope: "chat", id: "c1", value: null });
  const agent = pickerTarget("bot", here);
  assert.deepEqual([agent.id, agent.saved, agent.inherited, agent.inheritedSpeed], ["bot1", bot.model, settings.model, "fast"]);
  const global = pickerTarget("global", here);
  assert.deepEqual(pickerChange(global, bot.model, "off"), { scope: "global", id: null, value: bot.model, fastMode: "off" });
  assert.equal(pickerChange(global, null, undefined), undefined);
  assert.equal(pickerChange(global, global.saved, undefined), undefined);
});

test("team access, missing items and Router eligibility are checked for the destination", () => {
  const member = { ...owner, member: true, memberId: "sam", capabilities: ["model-router-v1"] };
  assert.deepEqual(pickerScopes("chat", member, { chat, bot }), ["chat"]);
  assert.deepEqual(pickerScopes("chat", { ...member, memberId: "other" }, { chat, bot }), []);
  assert.deepEqual(pickerScopes("chat", owner, { bot }), []);
  assert.deepEqual(pickerScopes("bot", { ...owner, manage: false }, { bot }), []);
  assert.deepEqual(pickerScopes("upkeep", member, {}), []);
  assert.equal(routerAllowed("chat", member), true);
  assert.equal(routerAllowed("global", member), false);
  assert.equal(routerAllowed("bot", { ...owner, capabilities: [] }), false);
  for (const scope of ["upkeep", "backup", "botBackup", "compaction"]) assert.equal(routerAllowed(scope, owner), false);
});

test("editor and default pickers cannot promote a selection or invent an inherited model", () => {
  const here = { bot, settings, held: { value: null } };
  for (const scope of ["routine", "message", "routines", "subagents", "upkeep", "compaction", "backup", "botBackup", "bot", "global"]) {
    assert.deepEqual(pickerScopes(scope, owner, here), [scope]);
  }
  assert.equal(pickerTarget("routine", here).inherited, settings.routineModel);
  assert.equal(pickerTarget("message", here).inherited, bot.model);
  assert.equal(pickerTarget("subagents", here).inherited, undefined);
  assert.deepEqual(pickerScopes("message", owner, { bot }), []);
  assert.equal(pickerTarget("chat", { chat, settings }).source, "Global default");
  assert.notEqual(favoriteKey("a", { id: "same", provider: "one" }), favoriteKey("b", { id: "same", provider: "one" }));
  assert.notEqual(favoriteKey("a", { id: "same", provider: "one" }), favoriteKey("a", { id: "same", provider: "two" }));
});

test("the avatar model is the owner's, needs both avatar capabilities, never offers Router and clears to Automatic", () => {
  const both = ["avatar-generation-v2", "generated-avatars-v1", "model-router-v1"];
  assert.deepEqual(pickerScopes("avatar", { ...owner, capabilities: both }, {}), ["avatar"]);
  assert.deepEqual(pickerScopes("avatar", owner, {}), ["avatar"], "this computer");
  assert.deepEqual(pickerScopes("avatar", { ...owner, capabilities: ["generated-avatars-v1"] }, {}), [], "an older computer");
  assert.deepEqual(pickerScopes("avatar", { ...owner, capabilities: ["avatar-generation-v2"] }, {}), [], "no generated avatars");
  assert.deepEqual(pickerScopes("avatar", { ...owner, member: true, memberId: "sam", capabilities: both }, {}), [], "a member with manage rights");
  assert.equal(routerAllowed("avatar", { ...owner, capabilities: both }), false);
  const choice = { model: "quick", provider: "codex", reasoningEffort: "low" };
  const empty = pickerTarget("avatar", { settings });
  assert.deepEqual([empty.saved, empty.inherited, empty.id, empty.source], [null, undefined, null, "Automatic"]);
  assert.equal(pickerChange(empty, null), undefined, "nothing to clear");
  assert.deepEqual(pickerChange(empty, choice), { scope: "avatar", id: null, value: choice });
  const saved = pickerTarget("avatar", { settings: { ...settings, avatarModel: choice } });
  assert.deepEqual(pickerChange(saved, { ...choice, reasoningEffort: "high" }), { scope: "avatar", id: null, value: { ...choice, reasoningEffort: "high" } });
  assert.deepEqual(pickerChange(saved, null, "fast"), { scope: "avatar", id: null, value: null }, "Fast never rides along");
});

test("the sheet names its target, where a value comes from and what clearing goes back to", () => {
  const words = (scope, here) => pickerWords(pickerTarget(scope, here), "Gordie");
  const plain = { settings, bot, chat: { id: "c1" } };
  assert.deepEqual(words("chat", plain), { title: "This chat", apply: "Apply to this chat", clear: "Use bot default", own: "Set for this chat", inherited: "Inherited from Gordie\u2019s default" });
  const bare = words("chat", { settings, bot: { id: "bot1" }, chat: { id: "c1" } });
  assert.deepEqual([bare.clear, bare.inherited], ["Use global default", "Inherited from the global default"]);
  assert.match(words("chat", { ...plain, chat: { id: "c1", model: { model: "old" }, modelKept: true } }).own, /^Kept from before/);
  const channel = words("chat", { ...plain, chat: { id: "c1", topicChannel: {} } });
  assert.deepEqual([channel.title, channel.apply, channel.clear, channel.inherited], ["This channel", "Apply to this channel", "Use Lead\u2019s default", "Inherited from the Lead, Gordie"]);
  const forBot = words("bot", plain);
  assert.deepEqual([forBot.title, forBot.apply, forBot.clear], ["Gordie\u2019s default", "Apply to Gordie", "Use global default"]);
  assert.equal(words("global", plain).apply, "Apply everywhere");
});

test("a level the new model lacks is explained and refused, never swapped or invented", () => {
  const label = (level) => level[0].toUpperCase() + level.slice(1);
  const wide = { id: "wide", name: "Wide", provider: "claude", available: true, efforts: ["low", "medium", "high"], defaultEffort: "medium" };
  const narrow = { id: "narrow", name: "Narrow", provider: "codex", available: true, efforts: ["low", "medium"], defaultEffort: "low" };
  const plain = { id: "plain", name: "Plain", provider: "codex", available: true, efforts: [] };
  assert.deepEqual(pickModel(wide, "high", "codex"), { model: "wide", provider: "claude", reasoningEffort: "high" });
  const draft = pickModel(narrow, "high", "claude");
  assert.equal(draft.reasoningEffort, "high", "kept until the person chooses");
  assert.equal(validSelection(draft, undefined, narrow), false);
  assert.equal(levelIssue(draft, narrow, label), "Narrow has no High reasoning. Choose Low or Medium.");
  assert.equal(levelIssue({ ...draft, reasoningEffort: "low" }, narrow, label), undefined);
  assert.deepEqual(pickModel(plain, "high", "claude"), { model: "plain", provider: "codex" }, "a model without levels carries none");
  const router = { id: "router", name: "Botkins Router", provider: "botkins-router", available: true, efforts: ["lite", "balanced", "ultra"] };
  assert.equal(pickModel(router, "high", "claude").reasoningEffort, undefined);
  assert.equal(pickModel(wide, "ultra", "botkins-router").reasoningEffort, undefined);
});

test("a model's line and version come from its id, whatever stamps follow", () => {
  for (const [id, line, version] of [
    ["claude-opus-5-6", "claude-opus", [5, 6]], ["claude-opus-4-1-20250805", "claude-opus", [4, 1]], ["claude-3-5-sonnet-latest", "claude-sonnet", [3, 5]],
    ["claude-sonnet-4.5[1m]", "claude-sonnet", [4, 5]], ["gpt-6.2-sol", "gpt-sol", [6, 2]], ["gpt-4o", "gpt", [4]], ["o3-mini", "o-mini", [3]],
    ["gemini-3.1-pro-preview-05-06", "gemini-pro", [3, 1]], ["anthropic/claude-haiku-5-5", "claude-haiku", [5, 5]], ["kimi-k2-0905", "kimi-k", [2]],
    ["mystery", "mystery", []],
  ]) assert.deepEqual(modelLine(id), { line, version }, id);
});

test("older is decided by line and version, within one provider", () => {
  const model = (id, more = {}) => ({ id, provider: "claude", available: true, ...more });
  const list = [
    model("opus", { resolvedModel: "claude-opus-5-6" }), model("claude-opus-5-5"), model("claude-opus-4-1-20250805"), model("claude-sonnet-5-5"),
    model("claude-haiku-5-5"), model("claude-haiku-4-5"), model("claude-fable-5-2"),
    model("claude-opus-5-5", { provider: "copilot" }), model("gpt-6-luna", { provider: "codex" }), model("gpt-6.3-astra", { provider: "codex" }), model("custom", { provider: "codex" }),
  ];
  assert.deepEqual([...olderModels(list)].map((m) => m.provider + "/" + m.id), ["claude/claude-opus-5-5", "claude/claude-opus-4-1-20250805", "claude/claude-haiku-4-5"]);
  // A model this account can't use, or an unverified listing, replaces nothing.
  for (const newer of [{ available: false }, { supplemental: true }]) {
    assert.equal(olderModels([model("claude-sonnet-5-5"), model("claude-sonnet-5-6", newer)]).size, 0);
  }
});

test("one filter for each provider with models, in the catalog's order", () => {
  const models = [{ provider: "claude", providerName: "Claude" }, { provider: "codex", providerName: "ChatGPT" }, { provider: "claude", providerName: "Claude" }, { provider: "kiro" }];
  assert.deepEqual(pickerFilters(models, (id) => id.toUpperCase()), [{ provider: "claude", name: "Claude" }, { provider: "codex", name: "ChatGPT" }, { provider: "kiro", name: "KIRO" }]);
});

test("quick picks are the starred models, then the last ones set, each at its last level", () => {
  const model = (id, efforts = ["low", "high"], available = true) => ({ id, provider: "claude", available, efforts });
  const models = ["a", "b", "c", "d", "e", "f", "g", "h"].map((id) => model(id)).concat(model("gone", ["low"], false));
  const key = (id) => favoriteKey("home", models.find((m) => m.id === id));
  let picks;
  for (const [at, id] of ["a", "b", "c", "d", "e", "f", "g", "gone"].entries()) picks = rememberPick(picks, key(id), id === "g" ? "max" : "high", at + 1);
  const quick = quickPicks(models, [key("h"), key("b"), key("gone")], picks, "home");
  assert.deepEqual(quick.map(({ model, effort }) => [model.id, effort]), [["b", "high"], ["h", undefined], ["g", undefined], ["f", "high"], ["e", "high"], ["d", "high"], ["c", "high"]]);
  assert.deepEqual(quickPicks(models, [], undefined, "home"), []);
  assert.deepEqual(quickPicks(models, [key("h")], picks, "another computer").map(({ model }) => model.id), []);
});

test("saved picks are read with care and stay small", () => {
  assert.deepEqual(cleanPicks({ a: { at: 1, effort: "low" }, b: { at: "soon" }, c: null, d: { at: 2, effort: 3 } }), { a: { at: 1, effort: "low" } });
  for (const bad of [null, [], "x", 4]) assert.deepEqual(cleanPicks(bad), {});
  let picks;
  for (let i = 0; i < 80; i++) picks = rememberPick(picks, "m" + i, undefined, i);
  assert.equal(Object.keys(picks).length, 60);
  assert.equal(picks.m79.at, 79);
  assert.equal(picks.m0, undefined);
});

test("the card says the plan, what is left and where the level comes from", () => {
  assert.equal(planLine("Claude", "Max", 60), "Claude Max \u00b7 60% left");
  assert.equal(planLine("Claude", "Claude Max 20x"), "Claude Max 20x");
  assert.equal(planLine("OpenRouter", undefined, undefined, true), "OpenRouter \u00b7 billed by use");
  const here = { settings: { model: { model: "base", reasoningEffort: "low" } }, bot: { id: "b", model: { model: "writer", reasoningEffort: "medium" } }, chat: { id: "c" } };
  const chat = pickerTarget("chat", here);
  assert.equal(levelFrom(chat, "Gordie", null), "Gordie\u2019s default");
  assert.equal(levelFrom(chat, "Gordie", { model: "writer", reasoningEffort: "high" }), "This chat");
  assert.equal(levelFrom(chat, "Gordie", { model: "writer" }), "Model default");
  assert.equal(levelFrom(pickerTarget("chat", { ...here, bot: { id: "b" } }), "Gordie", null), "Global default");
});

