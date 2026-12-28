// Settings, models, providers, usage, updates, telemetry, caches, computer use, Mac tools, the node host.
import assert from "node:assert/strict";
import { capacity } from "../../../../desktop/desktop/compute/host.mjs";
import { MODEL } from "../model.mjs";
import { memberPhone, scene } from "../team-lib.mjs";

/** A call made as this computer's own window (what a phone may not do); the answer is kept. */
const win = async (h, method, ...args) => {
  let said;
  try {
    said = { ok: (await h.host.call(method, args)) ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("window " + method, said);
  return said.ok;
};

/** Columns of an export that hold a measured time, or a part of the prompt (the turn's own, another area). */
const MEASURED = /_ms$|^(system|tools|subagents|median_tool_schema)_tokens$|^overhead_pct$/;
/** An export's text without what two runs can't agree on. A page keeps its whole shape, its numbers blanked. */
const steady = (text) => {
  // A bot's color comes from its id, which is random.
  if (text.startsWith("<!doctype")) return text.replace(/#[0-9A-F]{6}/gi, "#C").replace(/\d+(\.\d+)?/g, "N").replace(/N ?(ms|s)\b/g, "Nt");
  const [head, ...rows] = text.split("\n").map((line) => line.split(","));
  return [head, ...rows.map((row) => row.map((cell, at) => (MEASURED.test(head[at] ?? "") && cell !== "" ? "N" : cell)))].join("\n");
};
/** 20261222-2254 as minutes. */
const minute = (text) => Date.parse(text.replace(/(....)(..)(..)-(..)(..)/, "$1-$2-$3T$4:$5Z")) / 60000;
/** A call that answers an export, as a phone or as the window; kept steady. */
const exported = async (h, as, method, ...args) => {
  let said;
  try {
    said = { ok: (await (as === "window" ? h.host.call(method, args) : h.raw(method, ...args))) ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  if (typeof said.ok?.text === "string") said.ok.text = steady(said.ok.text);
  // Each host is asked at its own minute. How far back the export goes stays in its name.
  if (typeof said.ok?.name === "string") said.ok.name = said.ok.name.replace(/(\d{8}-\d{4})-to-(\d{8}-\d{4})/, (_, from, to) => "<" + (minute(to) - minute(from)) + " min>");
  h.keep((as === "window" ? "window " : "") + method, said);
};

/** Every setting: [key, good values, wrong values]. */
const SETTINGS = [
  ["foldTools", [false, true], ["yes", 1, null]],
  ["showThinking", [false, true], ["no"]],
  ["foldThinking", [false, true], [0]],
  ["showUpdates", [false, true], ["x"]],
  ["onboarded", [true, false], ["done"]],
  ["linkPreviews", [false, true], ["off"]],
  ["readAloud", [true, false], [1]],
  ["showRoutineChats", [true, false], ["1"]],
  ["teamwork", [false, true], [null]],
  ["selfImprovement", [false, true], ["on"]],
  ["upkeep", [false, true], [2]],
  ["realtimeComputerUse", [false], ["on"]],
  ["nativeBrowserPersist", [false, true], ["on"]],
  ["deviceSimulators", [false], ["on"]],
  ["deviceSimulatorAgentControl", [true, false], ["on"]],
  ["codeMode", [true, false], ["on"]],
  ["cacheWarming", [true, false], ["on"]],
  ["longPromptCache", [false, true], ["on"]],
  ["continuityShare", ["people", "all", "off"], ["some", true]],
  ["nativeBrowserDisplay", ["visible", "headless", "auto"], ["both"]],
  ["nativeBrowserArgs", ["--window-size=800,600", ""], ["--no-sandbox", 5]],
  ["approval", ["read", "assisted", "all", "ask"], ["maybe"]],
  ["clarify", [["missing", "choices"], ["changes", "changes"], []], ["missing", ["nothing"]]],
  ["clarificationInstructions", ["  ask me about money  ", ""], ["x".repeat(4001), 5]],
  ["access", [{ allBots: false }, { allBots: true }], [{}, { allBots: 1 }, { allBots: true, more: 1 }, "all"]],
  ["autoSummarize", [10, 0, 30], [3, 31, "five", 7.5]],
  ["toolCallTimeoutMinutes", [30, 0, 240, 15], [241, -1, 1.5, "5"]],
  ["compactOnResumeMinutes", [120, 0, 5, 1440, 60], [4, 1441, "x"]],
  ["autoCompactPercent", [70, 25, 95, 50], [24, 96, 60.5, "50"]],
  ["compactKeepPercent", [10, 5, 20], [4, 51, 45]],
  ["selfImprovementMaxChanges", [5, null], [0, 1.5, "3"]],
  ["tasksMax", [4, 0, null], [-1, 10000, "2"]],
  ["tasksPerBot", [2, 0, null], [-1, 10000, 1.5]],
  ["repliesMax", [3, 0, null], [1, -2, "x"]],
  ["decisionSensitivity", ["conservative", "balanced", null], ["wild"]],
  ["tasksCreatorReviewExisting", [true, false], ["x"]],
  ["harness", ["botkins"], ["nothing", 5]],
  ["claudeArtifactModel", ["sonnet", "opus", "haiku"], ["gpt"]],
  ["modelMeter", ["on", "off", "auto"], ["always"]],
  ["continuityParts", ["off", "on"], ["maybe"]],
  ["harnessEngine", ["botkins"], ["elsewhere"]],
  ["toolLoading", ["always", "deferred", "auto"], ["never"]],
  ["harnessMigrationNotice", [null, false], [true, "x"]],
  ["ompMigrated", [null, false], [true]],
  ["macTools", [], [{ imessage: "read" }]],
  ["notFound", [], [1]],
];

// The two hosts sample a live machine at different instants. Check the
// capacity each actually offered against its own load, including pressure.
const checkResources = (view) => {
  if (view) assert.equal(view.capacity, capacity(view.metrics));
};

// System, tools and subagent definitions share the model's context budget.
// Their proportions depend on the tools exposed by the host. Verify the
// arithmetic on each host, and still compare totals and conversation tokens.
const checkContext = (row, aggregate) => {
  if (!row?.contextTurns) return;
  const parts = ["system", "tools", "subagents", "conversation"];
  const total = parts.reduce((sum, key) => sum + row.sums[key], 0);
  assert.ok(total > 0);
  assert.equal(row.avgContext, Math.round(total / row.contextTurns));
  for (const key of parts) {
    const sum = row.sums[key];
    assert.ok(Number.isSafeInteger(sum) && sum >= 0);
    assert.equal(row[key], Math.round(sum / row.contextTurns));
    if (aggregate) assert.ok(Math.abs(row.shares[key] - sum / total) < 1e-12);
  }
};

/** What differs on purpose or is measured; shared by the scenarios that read these. */
const COMMON = {
  "appInfo\\.ok\\.node$": "Botkins in Rust runs no Node, so it has no Node version to tell",
  "harnesses\\.ok\\[0\\]\\.(description|version)$": "JavaScript shows the legacy Pi's version and an empty description (a class field hides the getter); Rust has the one harness, with its own",
  "(workspaceStats|workspacePrune)\\.ok\\.(bytes|beforeBytes|afterBytes)$": "The size on disk is measured and differs by what each host writes",
  "hostResources\\.ok\\.capacity$": "Capacity uses the sampled load and is checked against it on each host",
  "hostResources\\.ok\\.metrics\\.(load1|pressure|runnable)$": "The load of the computer is measured",
  "bot [^.]*\\.look": "The look of a new bot is picked at random",
  "last\\.harness(Engine)?Picked$": "A harness that an app sends is heard here and changes nothing: there is one",
};

const SCENARIOS = [
  {
    name: "reads at first",
    ignore: COMMON,
    async run(h) {
      for (const method of ["appInfo", "models", "providers", "harnesses", "decisionModels", "modelHolds", "usage", "usagePrices", "telemetryStatus", "workspaceStats", "nodeStatus", "appUpdateStatus", "providerUsage", "hostResources", "usageTurns", "nodeAuditLog", "providerServices"]) {
        const result = await h.try(method);
        if (method === "hostResources") checkResources(result);
      }
      for (const method of ["macToolsStatus", "computerUseStatus", "nativeBrowserStatus", "jobUsage"]) await win(h, method);
      await h.part("settings");
    },
  },
  {
    name: "each setting, good and wrong",
    ignore: COMMON,
    async run(h) {
      const settings = () => h.parts.settings;
      // After a call, a switch that this one doesn't touch says that the parts are up to date.
      let flip = false;
      const settled = async (key) => {
        const mark = key === "teamwork" ? "upkeep" : "teamwork";
        flip = !flip;
        await h.raw("setPreferences", { [mark]: flip });
        await h.until(() => settings()?.[mark] === flip, "the settings part");
      };
      h.keep("first", settings());
      for (const [key, good, wrong] of SETTINGS) {
        const seen = [];
        for (const value of [...good, ...wrong]) {
          await h.try("setPreferences", { [key]: value });
          await settled(key);
          seen.push(settings()[key] ?? null);
        }
        h.keep("settings " + key, seen);
      }
      h.keep("last", settings());
    },
  },
  {
    name: "providers: settings, keys, switches",
    ignore: COMMON,
    model: () => "ok",
    async run(h) {
      await h.try("providers");
      await h.try("providers", true);
      await h.try("harnesses");
      // The settings of each keyed provider.
      await h.try("providerConfigure", "openrouter", {});
      await h.try("providerConfigure", "openrouter", { name: "x" });
      await h.try("providerConfigure", "openrouter", null);
      await h.try("providerConfigure", "openrouter", "text");
      await h.try("providerConfigure", "openrouter", []);
      await h.try("providerConfigure", "nothing", {});
      await h.try("providerConfigure", "botkins", {});
      await h.try("providerConfigure", "foundry", { endpoint: "https://res.services.ai.azure.com", models: [{ id: "gpt-x" }] });
      await h.try("providerConfigure", "foundry", { endpoint: "https://res.services.ai.azure.com/openai/v1/", apiVersion: "2024-10-21", name: "Mine", models: [{ id: "gpt-x", name: "GPT X", api: "responses", contextWindow: 128000, maxOutput: 4096, efforts: ["Low", "high", "low"] }] });
      for (const config of [
        { endpoint: "http://res.example.com" },
        { endpoint: "https://u:p@res.example.com" },
        { endpoint: "https://res.example.com/other" },
        { endpoint: "https://res.example.com?x=1" },
        { endpoint: 5 },
        { endpoint: "nothing" },
        { endpoint: "https://res.example.com", apiVersion: "no spaces" },
        { endpoint: "https://res.example.com", name: "x".repeat(81) },
        { endpoint: "https://res.example.com", name: "two\nlines" },
        { endpoint: "https://res.example.com", baseUrl: "https://x.example.com" },
        { endpoint: "https://res.example.com", models: "all" },
        { endpoint: "https://res.example.com", models: [1] },
        { endpoint: "https://res.example.com", models: [{ id: "bad id" }] },
        { endpoint: "https://res.example.com", models: [{ id: "a" }, { id: "a" }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", extra: 1 }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", api: "chat" }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", contextWindow: 0 }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", maxOutput: 1.5 }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", efforts: "high" }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", efforts: ["extreme"] }] },
        { endpoint: "https://res.example.com", models: [{ id: "a", name: "x".repeat(81) }] },
        { endpoint: "https://res.example.com", models: Array.from({ length: 51 }, (_, index) => ({ id: "m" + index })) },
        { endpoint: "https://res.example.com", models: Array.from({ length: 50 }, (_, index) => ({ id: "m" + index })) },
      ]) await h.try("providerConfigure", "foundry", config);
      await h.try("providerConfigure", "foundry", {});
      for (const config of [
        { baseUrl: "http://127.0.0.1:9/v1/", api: "completions", name: "Local", models: [{ id: "m1", efforts: ["low"] }] },
        { baseUrl: "http://192.168.1.5:11434/v1" },
        { baseUrl: "http://example.com/v1" },
        { baseUrl: "https://api.example.com/v1", api: "responses" },
        { baseUrl: "https://api.example.com/v1", api: "chat" },
        { baseUrl: "https://api.example.com/" + "x".repeat(300) },
        { baseUrl: "ftp://api.example.com" },
        { baseUrl: "https://api.example.com/v1?x=1" },
        { baseUrl: "https://api.example.com/v1#top" },
        { baseUrl: 5 },
        { endpoint: "https://res.example.com" },
        { baseUrl: "https://api.example.com/v1", models: [{ id: "decision-1", api: "decisions" }, { id: "x", api: "realtime" }] },
      ]) await h.try("providerConfigure", "openai-api", config);
      // Keys: made up, and never shown.
      await h.try("providerUseToken", "openrouter", "not-an-openrouter-key");
      await h.try("providerUseToken", "openrouter", "sk-or-made-up-value-1234");
      await h.try("providerUseToken", "openrouter", "has space");
      await h.try("providerUseToken", "openrouter", "");
      await h.try("providerUseToken", "openrouter", "x".repeat(8001));
      await h.try("providerUseToken", "openrouter", 5);
      await h.try("providerUseToken", "foundry", "made-up-azure-key");
      await h.try("providerUseToken", "openai-api", "made-up-endpoint-key");
      await h.try("providerUseToken", "botkins", "made-up");
      await h.try("providerUseToken", "nothing", "made-up");
      await h.try("providerUseToken", "openrouter", "sk-or-made-up-value-1234", { service: "x" });
      await h.try("providers");
      // On and off.
      for (const [id, on] of [["openrouter", false], ["openrouter", true], ["openrouter", "yes"], ["foundry", false], ["nothing", true], ["botkins", false], ["openai-api", true], [5, true], ["openai-api", null]])
        await h.try("setProviderEnabled", id, on);
      await h.try("providers");
      // Sign-in ways and their refusals.
      for (const id of ["openrouter", "foundry", "openai-api", "botkins", "nothing", 5]) {
        await h.try("providerSignInStart", id);
        await h.try("signIn", id);
        await h.try("auth", id);
        await h.try("cancelSignIn", id);
        await h.try("installProvider", id);
        await h.try("updateProviderCli", id);
        await h.try("providerCliSetup", id, {});
        await h.try("providerServices", id);
        await h.try("providerServices", id, "abc");
        await h.try("connectProviderService", id, "x");
        await h.try("finishProviderService", id, "x", "a", "c");
        await h.try("cancelProviderService", id, "x");
        await h.try("disconnectProviderService", id, "x");
      }
      await h.try("providerSignInRead", "nothing", 0);
      await h.try("providerSignInInput", "nothing", "x");
      await h.try("providerSignInCancel", "nothing");
      await h.try("auth");
      await h.try("signOut", "openrouter");
      await h.try("signOut", "foundry");
      await h.try("signOut", "nothing");
      await h.try("providers");
      await h.try("providerUsage");
      await h.try("providerUsage", { refresh: true });
      await h.try("consumeProviderResetCredit", {});
      await h.try("consumeProviderResetCredit", { provider: "openrouter" });
      await h.part("settings");
    },
  },
  {
    name: "models: choices for each purpose",
    ignore: COMMON,
    model: () => "ok",
    async run(h) {
      await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot");
      const made = await h.raw("createChat", bot.id);
      const chat = await h.until(() => h.chat(made?.id ?? made), "the new chat");
      const ask = (method, ...args) => (h.keep("ask", [method, ...args]), h.try(method, ...args));
      const good = { provider: "openai-api", model: MODEL };
      const settings = () => h.parts.settings;
      let flip = false;
      const settled = async () => {
        flip = !flip;
        await h.raw("setPreferences", { teamwork: flip });
        await h.until(() => settings()?.teamwork === flip, "the settings part");
        await h.sleep(120);
      };
      const picks = async (label) => {
        await settled();
        const s = settings();
        h.keep("settings " + label, Object.fromEntries(Object.entries(s).filter(([key]) => /model|fast|decision|realtime|computerUse/i.test(key))));
        h.keep("bot " + label, h.parts.bots.find((one) => one.id === bot.id));
        h.keep("chat " + label, h.chat(chat.id));
      };
      for (const options of [undefined, {}, { refresh: true }, { provider: "openai-api" }, { provider: "nothing" }, { provider: 5 }, { provider: "" }, { computerUse: true }, "x", [1]])
        await h.try("models", ...(options === undefined ? [] : [options]));
      await h.try("decisionModels");
      await h.try("modelHolds");
      await h.try("clearModelHold", "nothing");
      await h.try("clearModelHold");
      // The global model.
      await ask("setModel", "global", null, good);
      await ask("setModel", "global", null, { ...good, reasoningEffort: "high" });
      await ask("setModel", "global", null, { ...good, reasoningEffort: "extreme" });
      await ask("setModel", "global", null, { provider: "openai-api", model: "no-such-model" });
      await ask("setModel", "global", null, { provider: "nothing", model: MODEL });
      await ask("setModel", "global", null, null);
      await ask("setModel", "global", null, { model: MODEL });
      await ask("setModel", "global", null);
      await ask("setModel", "global", null, good, "fast");
      await ask("setModel", "global", null, good, "ultrafast");
      await ask("setModel", "global", null, good, "quick");
      await ask("setModel", "global", null, good, null);
      await ask("setModel", "nothing", null, good);
      await ask("setModel");
      await picks("global");
      // Bot and chat.
      await ask("setModel", "bot", bot.id, { ...good, reasoningEffort: "low" });
      await picks("bot");
      await ask("setModel", "bot", "nothing", good);
      await ask("setModel", "bot", bot.id, good, "fast");
      await ask("setModel", "chat", chat.id, { ...good, reasoningEffort: "medium" }, "ultrafast");
      await picks("chat");
      await ask("setModel", "chat", "nothing", good);
      await ask("setModel", "chat", chat.id, null);
      await ask("setModel", "bot", bot.id, null);
      await ask("setModel", "bot", bot.id, undefined, null);
      await picks("cleared");
      // The other purposes.
      for (const scope of ["routines", "subagents", "avatar", "compaction", "backup", "upkeep"]) {
        await ask("setModel", scope, null, good);
        await ask("setModel", scope, null, { ...good, reasoningEffort: "high" });
        await ask("setModel", scope, null, { provider: "openai-api", model: "no-such-model" });
        await ask("setModel", scope, "x", good);
        await ask("setModel", scope, null, good, "fast");
        await picks(scope + " set");
        await ask("setModel", scope, null, null);
        await ask("setModel", scope, null);
        await picks(scope + " cleared");
      }
      await ask("setModel", "computerUse", null, good);
      await ask("setModel", "computerUse", null, undefined);
      await ask("setModel", "computerUse", "x", good);
      await ask("setModel", "computerUse", null, { provider: "botkins-router", model: "router" });
      await ask("setModel", "computerUse", null, { model: "router" });
      await ask("setModel", "computerUse", null, null);
      await ask("setModel", "avatar", null, { provider: "botkins-router", model: "router" });
      await ask("setModel", "avatar", null, undefined);
      await ask("setModel", "avatar", "x", null);
      await ask("setModel", "botBackup", bot.id, good);
      await ask("setModel", "botBackup", bot.id, null);
      await ask("setModel", "botBackup", "nothing", good);
      await ask("setModel", "botBackup", bot.id, good, "fast");
      await ask("setModel", "global", null, { provider: "botkins-router", model: "router" });
      await ask("setModel", "chat", chat.id, { provider: "botkins-router", model: "router" });
      await ask("setModel", "backup", null, { provider: "botkins-router", model: "router" });
      await picks("purposes");
      // The decision model.
      await ask("setModel", "decision", null, null);
      await ask("setModel", "decision", null, { provider: "openai-api", model: MODEL });
      await ask("setModel", "decision", null, { provider: "nothing", model: "x" });
      await ask("setModel", "decision", null, good, "fast");
      await ask("setModel", "decision", null);
      await h.try("decisionModels");
      await h.try("setPreferences", { realtimeComputerUse: true });
      await h.try("setPreferences", { computerUse: true });
      await h.try("setPreferences", { computerUse: false });
      await picks("decision");
      await h.try("modelHolds");
      await h.try("harnesses");
      await h.try("models", { computerUse: true });
    },
  },
  {
    name: "usage: reports, prices and exports after turns",
    ignore: {
      ...COMMON,
      "\\.samples\\.firstTokenMs\\[\\d+\\]$": "How long the first words took is measured",
      "\\.(avgFirstTokenMs|p\\d+FirstTokenMs|ttftSumMs|ttftMs|medianMs|firstTokenMs|durationMs)$": "How long a turn took is measured",
      "\\.performance\\.(samples\\.)?toolSchemaTokens(\\[\\d+\\])?$": "The tool that searches chats says nothing of several harnesses here, which is a few tokens less",
      "\\.context\\.(sums\\.|shares\\.)?(tools|system|subagents)$": "The prompt and tool definitions are measured per host and checked by checkContext",
      "\\.byChatContext\\[\\d+\\]\\.(sums\\.)?(tools|system|subagents)$": "The prompt and tool definitions are measured per host and checked by checkContext",
    },
    // A tool turn is left out: the turn that uses one doesn't end in a trial, on either host.
    model: (text) => (/title/i.test(text) ? "A title" : "Done."),
    async run(h) {
      const made = {};
      for (const name of ["Ada", "Bo"]) {
        await h.raw("addBot", { name, role: "Answers", instructions: "You answer.", color: "blue" });
        made[name] = await h.until(() => h.parts.bots?.find((one) => one.name === name), "the bot " + name);
      }
      const chats = [];
      for (const name of ["Ada", "Bo"]) {
        const id = await h.raw("createChat", made[name].id);
        chats.push(await h.until(() => h.chat(id?.id ?? id), "the chat"));
      }
      // Each turn is waited for by its own words: a title asked for meanwhile is not the turn.
      const answering = (text) => h.model.asked.some((one) => !one.last.includes("<conversation>") && JSON.stringify(one.body.messages.at(-1)).includes(text));
      for (const [at, text] of [[0, "Hello."], [0, "Say it again."], [1, "Hi there."]]) {
        await h.turn(chats[at].id, text);
        await h.until(() => answering(text), "the model to be asked for " + text);
        await h.idle(chats[at].id);
      }
      await h.until(() => h.parts.runs?.length >= 3 && h.parts.runs.every((run) => run.status !== "Working"), "three finished runs");
      await h.sleep(1500);
      h.keep("asked", h.model.asked.map((one) => (one.last.includes("<conversation>") ? "title: " + (one.last.match(/Person: (.*)/)?.[1] ?? "") : "turn: " + (JSON.stringify(one.body.messages).match(/(Hello\.|Say it again\.|Hi there\.)/g) ?? []).join(","))).sort());
      for (const days of [undefined, 1, 7, 30, 90, 0, -1, "7", 365, 1.5]) await h.try("usage", ...(days === undefined ? [] : [days]));
      await h.try("usage", 7, { harness: "botkins" });
      await h.try("usage", 7, { harness: "pi" });
      await h.try("usage", 7, { harness: 5 });
      await h.try("usage", 7, { botId: made.Ada.id });
      await h.try("usage", 7, { chatId: chats[1].id });
      await h.try("usage", 7, { billing: "api" });
      await h.try("usage", 7, { billing: "plan" });
      await h.try("usage", 7, { group: "model" });
      await h.try("usage", 7, { group: "bot" });
      await h.try("usage", 7, { group: 5 });
      await h.try("usage", 7, { range: { from: Date.now() - 3600000, to: Date.now() + 60000 } });
      await h.try("usage", 7, { range: { from: 1, to: 2 } });
      await h.try("usage", 7, { range: "all" });
      await h.try("usage", 7, "text");
      await h.try("usageTurns");
      await h.try("usageTurns", {});
      await h.try("usageTurns", { chatId: chats[0].id });
      await h.try("usageTurns", { botId: made.Bo.id, limit: 1 });
      await h.try("usageTurns", { limit: 0 });
      await h.try("usageTurns", { limit: -3 });
      await h.try("usageTurns", { limit: "x" });
      await h.try("usageTurns", { chatId: "nothing" });
      await h.try("chatUsage", chats[0].id);
      await h.try("chatUsage", chats[0].id, { limit: 1 });
      await h.try("chatUsage", "nothing");
      await h.try("chatUsage");
      await h.try("chatCache", chats[0].id);
      await h.try("chatCache", "nothing");
      await h.try("usagePrices");
      await h.try("usagePrices", MODEL);
      await h.try("usagePrices", { provider: "openai-api", model: MODEL });
      await h.try("usagePrices", "gpt-5");
      await h.try("usagePrices", "claude-opus-5-5");
      await h.try("usagePrices", "");
      await h.try("usagePrices", 5);
      // Prices that the person set.
      for (const pricing of [
        { overrides: { [MODEL]: { input: 1, output: 2 } } },
        { overrides: { [MODEL]: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1.25 }, "other-model": { input: 0, output: 0 } } },
        { overrides: { [MODEL]: { input: -1, output: 2 } } },
        { overrides: { [MODEL]: { input: 1 } } },
        { overrides: { [MODEL]: { input: 1, output: 2, cacheRead: "x" } } },
        { overrides: { [MODEL]: { input: 100001, output: 2 } } },
        { overrides: { " ": { input: 1, output: 2 } } },
        { overrides: { [MODEL]: null } },
        { overrides: [] },
        { overrides: 5 },
        {},
        null,
        [],
        "x",
      ]) {
        await h.try("setPreferences", { pricing });
        await h.try("usagePrices", MODEL);
      }
      await h.try("setPreferences", { pricing: { overrides: { [MODEL]: { input: 3, output: 15, cacheRead: 0.3 } } } });
      await h.try("usagePrices", MODEL);
      await h.try("usage", 7);
      for (const [method, result] of h.transcript) {
        if (method !== "usage" || !result?.ok) continue;
        checkContext(result.ok.context, true);
        for (const row of result.ok.byChatContext ?? []) checkContext(row, false);
      }
      await h.try("usageTurns", { chatId: chats[0].id });
      await h.try("chatUsage", chats[0].id);
      // Exports. A picture (PNG) is not asked for: it needs a browser drawing the page.
      await exported(h, "phone", "exportUsageText", 7);
      await exported(h, "phone", "exportUsageText", 1, { harness: "botkins" });
      await exported(h, "phone", "exportUsageText", 90, { range: { from: Date.now() - 86400000, to: Date.now() + 1000 } });
      await exported(h, "phone", "exportUsageText");
      await exported(h, "phone", "exportUsageText", "x");
      const request = { days: 7, tab: "overview", scope: "view", format: "csv" };
      const tabs = ["overview", "context", "harnesses", "models", "bots", "activity", "limits"];
      for (const tab of [...tabs, "chats", "nothing"]) await exported(h, "phone", "exportUsageFile", { ...request, tab });
      for (const tab of tabs) await exported(h, "phone", "exportUsageFile", { ...request, tab, format: "html" });
      for (const tab of tabs) await exported(h, "phone", "exportUsageFile", { ...request, tab, format: "html", orientation: "portrait" });
      for (const more of [
        { scope: "full" },
        { scope: "full", format: "html" },
        { scope: "full", format: "html", orientation: "portrait", dark: true },
        { harness: "botkins" },
        { harness: "Bad Harness" },
        { botId: made.Ada.id },
        { botId: made.Ada.id, format: "html" },
        { botId: "bad id" },
        { days: 1, format: "html" },
        { days: 3 },
        { format: "pdf" },
        { scope: "all" },
        { orientation: "diagonal" },
        { range: { from: 5, to: 4 } },
        { range: { from: Date.now() - 3600000, to: Date.now() } },
        { range: { from: Date.now() - 3600000, to: Date.now() }, format: "html" },
      ]) await exported(h, "phone", "exportUsageFile", { ...request, ...more });
      for (const wrong of [null, [], "x", {}]) await exported(h, "phone", "exportUsageFile", wrong);
      await exported(h, "phone", "exportUsageFile");
      await exported(h, "window", "usageExportHere", request);
      await exported(h, "window", "usageExportHere", { ...request, scope: "full" });
      await exported(h, "window", "usageExportHere", { ...request, format: "html" });
      await exported(h, "window", "usageExportHere", { ...request, days: 2 });
      await exported(h, "window", "usageExportHere");
      // Saving asks for a place with a dialog, which a trial refuses.
      await win(h, "saveUsageExport", request);
      await win(h, "saveUsageExport", { ...request, days: 2 });
      await win(h, "exportUsage", 7);
      await win(h, "jobUsage", "nothing");
      await win(h, "jobUsage");
      await h.part("settings", (value) => value.pricing !== undefined);
    },
  },
  {
    name: "app, updates, telemetry, caches, stats and prune",
    ignore: COMMON,
    async run(h) {
      await h.try("appInfo");
      await h.try("appUpdateStatus");
      await h.try("checkAppUpdate");
      await h.try("installAppUpdate");
      for (const on of [true, false, "yes", null, undefined]) await h.try("setAppUpdateAuto", on);
      await h.try("appUpdateStatus");
      await h.try("telemetryStatus");
      await h.try("setTelemetry", false);
      await h.try("telemetryStatus");
      await h.try("setTelemetry", true, { by: "phone" });
      await h.try("telemetryStatus");
      await h.try("setTelemetry", "yes");
      await h.try("setTelemetry", false, { by: "other" });
      await h.try("telemetryStatus");
      await h.try("clearCache");
      await h.try("clearCache");
      // Neither host opens a page here. Only reports that are refused are made, so none is sent.
      await win(h, "openAppRelease");
      const good = { kind: "bug", title: "abcd", body: "abcd" };
      for (const report of [null, 5, "bug", {}, { ...good, kind: "other" }, { ...good, title: "abc" }, { ...good, title: "   abc   " }, { ...good, title: "x".repeat(121) }, { ...good, title: 5 }, { ...good, kind: "feature", body: "abc" }, { ...good, body: "x".repeat(8001) }, { ...good, body: null }, { ...good, title: "abc", diagnostics: true }]) {
        await win(h, "sendFeedback", report);
      }
      await h.try("workspaceStats");
      // Prune: what it asks for, how it refuses and what a dry run says.
      await h.try("workspacePrune");
      await h.try("workspacePrune", { dryRun: true });
      for (const options of [
        { mode: "trim", dryRun: true },
        { mode: "delete", dryRun: true },
        { mode: "nothing", dryRun: true },
        { mode: "trim", keepDays: 0, dryRun: true },
        { mode: "trim", keepDays: 1, dryRun: true },
        { mode: "trim", keepDays: 3650, dryRun: true },
        { mode: "trim", keepDays: 3651, dryRun: true },
        { mode: "trim", keepDays: "7", dryRun: true },
        { mode: "trim", keepRuns: -1, dryRun: true },
        { mode: "trim", keepRuns: 0, dryRun: true },
        { mode: "trim", keepRuns: 100000, dryRun: true },
        { mode: "trim", keepRuns: 100001, dryRun: true },
        { mode: "trim", keepDays: 30, keepRuns: 10, dryRun: true },
        5,
        "trim",
        null,
      ]) await h.try("workspacePrune", options);
      await h.try("workspacePrune", { mode: "trim", keepDays: 30, keepRuns: 10 });
      await h.try("workspacePrune", { mode: "delete", keepDays: 30, keepRuns: 10 });
      await h.try("workspaceStats");
      // The saved choice of the automatic prune.
      let mark = h.parts.settings?.teamwork !== true;
      for (const value of [{ auto: true }, { auto: true, mode: "trim", keepDays: 30, keepRuns: 10 }, { auto: false }, { auto: "yes" }, { mode: "nothing" }, { keepDays: 0 }, { keepDays: 3651 }, { keepRuns: -1 }, "on", null]) {
        await h.try("setPreferences", { workspacePrune: value });
        // A switch that this one doesn't touch tells that the settings part is up to date.
        mark = !mark;
        await h.raw("setPreferences", { teamwork: mark });
        await h.until(() => h.parts.settings?.teamwork === mark, "the settings part");
        await h.sleep(120);
        h.keep("workspacePrune " + JSON.stringify(value), h.parts.settings?.workspacePrune ?? null);
      }
      await h.part("settings");
    },
  },
  {
    name: "computer use, Mac tools and the native browser",
    ignore: { ...COMMON, "requestScreenPermission\\.error$": "The JavaScript trial has no screen to ask and says so before it reads the name; its desktop app answers \"Unknown permission\", as Rust does" },
    async run(h) {
      await win(h, "computerUseStatus");
      await win(h, "macToolsStatus");
      await win(h, "nativeBrowserStatus");
      // Mac tools: the levels are the window's to change; on this computer they are refused or follow macOS.
      for (const [tool, level] of [["imessage", "off"], ["imessage", "read"], ["imessage", "interact"], ["mail", "read"], ["mail", "interact"], ["mail", "off"], ["imessage", "off"], ["nothing", "read"], ["mail", "maybe"], ["mail", null], [null, "off"], [5, "off"]]) {
        await win(h, "setMacTool", tool, level);
        await win(h, "macToolsStatus");
      }
      await win(h, "grantMacTool", "nothing");
      await win(h, "grantMacTool");
      // A permission is asked for only by a name that no system knows, and the local network's page isn't opened here.
      await win(h, "requestScreenPermission", "nothing");
      await win(h, "requestScreenPermission");
      for (const kind of ["nothing", null, 5]) await win(h, "requestComputerUsePermission", kind);
      await win(h, "allowLocalNetwork");
      // grantMacTool of a real permission opens System Settings, so it is only asked down to its refusal.
      await h.try("setPreferences", { macTools: { imessage: "read" } });
      await h.try("setPreferences", { realtimeComputerUse: true });
      await h.try("setPreferences", { nativeBrowserPersist: true });
      await h.try("clearNativeBrowserProfile");
      await h.try("clearNativeBrowserProfile");
      await win(h, "nativeBrowserStatus");
      await win(h, "computerUseStatus");
      checkResources(await h.try("hostResources"));
      await h.part("settings");
    },
  },
  {
    name: "node host: setup, modes, allow list, shares, audit",
    ignore: { ...COMMON, "\\.(createdAt|updatedAt|at|time|ts)$": "Times of the moment", "(rule|grant|share)[^.]*\\.id$": "Ids of rules and grants are random" },
    async run(h) {
      await h.try("nodeStatus");
      await h.try("nodeAuditLog");
      // A name is always given: without one the system's computer name would be read.
      for (const name of ["Studio", "  Studio  ", "Two\nlines\u0001x", "x".repeat(120)]) {
        await h.try("nodeSetup", name);
        await h.try("nodeStatus");
      }
      await h.try("nodeSetup", "Studio");
      await h.try("nodeRename", "Studio");
      await h.try("nodeRename", "Workshop");
      await h.try("nodeRename", "Workshop");
      await h.try("nodeRename", "x".repeat(120));
      await h.try("nodeRename", "Bench");
      await h.try("nodePause", true);
      await h.try("nodePause", true);
      await h.try("nodePause", false);
      await h.try("nodePause", "yes");
      await h.try("nodeSetWholeComputer", true);
      await h.try("nodeSetWholeComputer", true);
      await h.try("nodeSetWholeComputer", false);
      await h.try("nodeSetWholeComputer", 1);
      for (const mode of ["deny", "allowlist", "ask", "full", "ask", "Full", "nothing", "", null, 5]) await h.try("nodeSetExecMode", mode);
      await h.try("nodeSetExecMode");
      // The allow list: what a rule may hold, a repeat, a long pattern, and removing.
      const rules = [
        { pattern: "git status" },
        { pattern: "git status" },
        { pattern: "ls *", botId: "bot_a" },
        { pattern: "  npm test  " },
        { pattern: "x".repeat(300) },
        { pattern: "" },
        { pattern: 5 },
        { botId: "bot_a" },
        { pattern: "line\nbreak" },
        { pattern: "ok", botId: "b".repeat(200) },
        {},
        "git",
        null,
      ];
      for (const rule of rules) await h.try("nodeAddAllowlistRule", rule);
      await h.try("nodeAddAllowlistRule");
      const status = await h.raw("nodeStatus");
      const ids = (status?.execPolicy?.allowlist ?? []).map((rule) => rule.id);
      h.keep("allow list size", ids.length);
      for (const id of [undefined, "", "rule_nope", 5, null]) await h.try("nodeRemoveAllowlistRule", id);
      for (let i = 0; i < ids.length; i++) await h.try("nodeRemoveAllowlistRule", ids[i]);
      await h.try("nodeRemoveAllowlistRule", ids[0] ?? "rule_x");
      await h.try("nodeStatus");
      // Sharing a project folder.
      const folder = h.host.root + "/home/shared-field";
      const { mkdirSync } = await import("node:fs");
      mkdirSync(folder, { recursive: true });
      const project = await h.raw("createProject", { name: "Field", folder });
      const projectId = project?.id ?? project;
      await h.try("nodeShareProject", projectId);
      await h.try("nodeShareProject", projectId, true);
      await h.try("nodeShareProject", projectId, false);
      await h.try("nodeShareProject", projectId, false);
      await h.try("nodeShareProject", projectId, 0);
      await h.try("nodeShareProject", projectId);
      await h.try("nodeShareProject", "missing");
      await h.try("nodeShareProject", 5);
      await h.try("nodeShareProject");
      await h.try("nodeStatus");
      const shared = await h.raw("nodeStatus");
      const grants = (shared?.grants ?? []).map((grant) => grant.id);
      h.keep("grants", grants.length);
      for (const id of [undefined, "", "grant_nope", 5]) await h.try("nodeRevokeGrant", id);
      for (const id of grants) await h.try("nodeRevokeGrant", id);
      await h.try("nodeRevokeGrant", grants[0] ?? "grant_x");
      // The audit log and its limits.
      for (const limit of [undefined, 0, 1, 5, 50, 250, 251, 1000, -1, "3", 2.5, null]) await h.try("nodeAuditLog", limit);
      // The window's own calls to another computer of the team: there is none.
      await win(h, "nodeRemoteStatus", "nothing");
      await win(h, "nodeRemoteStatus");
      await win(h, "nodeRemoteControl", "nothing", "pause");
      await win(h, "nodeRemoteControl");
      await h.try("nodeDisconnect");
      await h.try("nodeDisconnect");
      await h.try("nodeStatus");
      await h.try("nodeAuditLog");
      await h.part("settings");
    },
  },
  {
    name: "a team member's phone: what each may do in settings",
    model: () => "ok",
    ignore: COMMON,
    run: scene(async (h) => {
      const invite = await h.call("link.team.createInvite", { maxUses: 5 });
      h.known["<code>"] = invite.code;
      await h.call("link.team.saveGroup", { id: "g_admins", name: "Admins", roleId: "r_admin" });
      const few = await memberPhone(h, invite, "Few", { group: "g_everyone" });
      const many = await memberPhone(h, invite, "Many", { group: "g_admins" });
      const calls = [
        ["appInfo"], ["models"], ["providers"], ["harnesses"], ["decisionModels"], ["modelHolds"], ["usage"], ["usagePrices"], ["usageTurns"], ["providerUsage"],
        ["telemetryStatus"], ["workspaceStats"], ["nodeStatus"], ["nodeAuditLog"], ["hostResources"], ["appUpdateStatus"], ["providerServices", "openrouter"],
        ["setPreferences", { foldTools: true }], ["setPreferences", { foldTools: "x" }], ["setTelemetry", false, { by: "phone" }],
        ["setModel", "global", null, "ok"], ["setProviderEnabled", "openrouter", true], ["clearModelHold", "nothing"],
        ["workspacePrune", { mode: "trim", keepDays: 30, dryRun: true }], ["clearCache"], ["setAppUpdateAuto", true],
        ["nodeSetup", "Member node"], ["nodeSetExecMode", "deny"], ["nodeAddAllowlistRule", { pattern: "ls" }], ["nodeDisconnect"],
        ["providerConfigure", "openrouter", { name: "Mine" }], ["exportUsageText", { days: 7 }],
      ];
      for (const [label, phone] of [["few", few], ["many", many]]) {
        for (const [method, ...args] of calls) {
          const said = await Promise.race([phone.client.call(method, ...args).then((ok) => ({ ok: ok ?? null }), (error) => ({ error: error?.message ?? String(error) })), h.sleep(8000).then(() => ({ error: "(no answer)" }))]);
          if (method === "hostResources") checkResources(said.ok);
          h.keep(label + " " + method, said);
        }
      }
      await h.part("settings");
    }),
  },
];

export default SCENARIOS;
