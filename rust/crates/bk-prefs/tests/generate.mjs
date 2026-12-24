// Writes the golden vectors the Rust tests replay: node tests/generate.mjs
// Every answer comes from the JavaScript modules in desktop/desktop, run as they are.
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const host = resolve(here, "../../../../desktop/desktop");
const NOW = 1_700_000_000_000;
Date.now = () => NOW;
const load = (file) => import(join(host, file));
mkdirSync(join(here, "golden"), { recursive: true });
mkdirSync(join(here, "../src/data"), { recursive: true });
copyFileSync(join(host, "themes.json"), join(here, "../src/data/themes.json"));

const prefs = await load("preferences.mjs");
const quick = await load("quick-chat.mjs");
const startup = await load("startup.mjs");
const looks = await load("looks.mjs");
const bundle = await load("link/template-bundle.mjs");
const templates = await load("templates.mjs");
const agents = await load("agents.mjs");
const mainChat = await load("link/main-chat.mjs");
const hold = await load("hold-dictate.mjs");
const proactive = await load("proactive-settings.mjs");
const prune = await load("workspace-prune.mjs");
const summaries = await load("summaries.mjs");
const climber = await load("hill-climber.mjs");
const harness = await load("harness/index.mjs");
const chromium = await load("browser/chromium.mjs");
const orchestration = await load("orchestration.mjs");
const mactools = await load("mactools.mjs").catch(() => ({}));
const starters = await load("starters.mjs");
const firstParty = await load("agent-templates-first-party.mjs");

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
// An argument that is `undefined` is written as {"$undefined":true}, so a check sees it as the JavaScript did and not as null.
const encode = (value) => JSON.parse(JSON.stringify(value, (_key, held) => (held === undefined ? { $undefined: true } : held)));
const decode = (value) => {
  if (Array.isArray(value)) return value.map(decode);
  if (value && typeof value === "object") {
    if (value.$undefined === true && Object.keys(value).length === 1) return undefined;
    return Object.fromEntries(Object.entries(value).map(([key, held]) => [key, decode(held)]));
  }
  return value;
};
const files = {};
// Big values that many cases share are written once, at the top of the file, and named in the cases.
const named = {};
const nameOf = (value) => {
  const text = JSON.stringify(value);
  for (const [name, held] of Object.entries(named)) if (JSON.stringify(held) === text) return { $named: name };
  return undefined;
};
const shrink = (args) => args.map((arg) => (arg !== null && typeof arg === "object" ? nameOf(arg) ?? arg : arg));
const recorder = (file) => {
  const cases = (files[file] ??= []);
  const record = (fn, call, ...args) => {
    const copy = encode(args);
    let out;
    try {
      const value = call(...decode(copy));
      out = value === undefined ? {} : { ok: clone(value) };
    } catch (error) {
      out = { error: String(error.message) };
    }
    cases.push({ fn, args: shrink(copy), ...out });
  };
  const each = (fn, call, lists) => lists.forEach((args) => record(fn, call, ...args));
  return { record, each, cases };
};

// Values every check has to take: the right type, near-misses and the wrong types.
const PROBES = [null, true, false, 0, 1, -1, 2, 3, 5, 10, 24, 25, 50, 95, 96, 100, 101, 240, 241, 1440, 1441, 1.5, "", " ", "x", "on", "off", "auto", " auto ", [], [1], ["a"], {}, { a: 1 }];

// ── settings ───────────────────────────────────────────────────────────────────────────────────
{
  const { each, record } = recorder("preferences");
  const base = clone(prefs.defaultSettings);
  named.base = base;
  each("defaultSettings", () => prefs.defaultSettings, [[]]);
  each("toolCallTimeoutField", prefs.toolCallTimeoutField, PROBES.map((v) => [v]));
  each("compactOnResumeField", prefs.compactOnResumeField, PROBES.map((v) => [v]));
  each("autoCompactPercentField", prefs.autoCompactPercentField, PROBES.map((v) => [v]));
  each("compactKeepPercentField", prefs.compactKeepPercentField, PROBES.map((v) => [v]));
  each("resolveCompactionPercents", prefs.resolveCompactionPercents, [
    [{}, {}], [{}, { autoCompactPercent: 60 }], [{}, { compactKeepPercent: 40 }], [{}, { autoCompactPercent: 30, compactKeepPercent: 25 }], [{}, { autoCompactPercent: 30, compactKeepPercent: 20 }],
    [{ autoCompactPercent: 70, compactKeepPercent: 30 }, {}], [{ autoCompactPercent: 70, compactKeepPercent: 30 }, { autoCompactPercent: 40 }], [{ autoCompactPercent: 70, compactKeepPercent: 30 }, { compactKeepPercent: 45 }],
    [{ autoCompactPercent: 24 }, {}], [{ autoCompactPercent: "x", compactKeepPercent: null }, {}], [{}, { autoCompactPercent: 96 }], [{}, { compactKeepPercent: 51 }], [{}, { autoCompactPercent: 25, compactKeepPercent: 50 }],
    [{}, { autoCompactPercent: null }], [{}, { autoCompactPercent: "60" }],
  ]);
  each("providersField", prefs.providersField, [[undefined], ...PROBES.map((v) => [v]), [{ a: { enabled: true } }], [{ a: true, b: false }], [{ "2": 1, a: 2, "1": 3 }]]);
  const saved = [
    undefined, null, [], { theme: "dark" }, { theme: "bad" }, { colorTheme: "fern", themePicked: true }, { colorTheme: "botkins" }, { colorTheme: "botkins", themePicked: true }, { colorTheme: "nope" },
    { darkColorTheme: "fig" }, { darkColorTheme: "nope" }, { contrast: 50 }, { contrast: 101 }, { contrast: -1 }, { contrast: 12.5 }, { textSize: "large" }, { textSize: "x" }, { backdrop: "mesh" }, { backdrop: "x" },
    { thinkingStyle: "coast" }, { thinkingStyle: "x" }, { font: "lora" }, { font: "botkins" }, { font: "botkins", fontPicked: true }, { font: "nope" }, { bubble: "#AABBCC" }, { bubble: "red" }, { agentMessages: "bubbles" },
    { agentBubble: "#112233" }, { avatarAnimations: false }, { avatarAnimations: "no" }, { lightBackground: "paper" }, { lightBackground: "sage", darkBackground: "forest" }, { darkBackground: "midnight" },
    { lightBackground: "paper", themePicked: true }, { lightBackground: "weird" }, { fontPicked: true }, { themePicked: "yes" }, { colorTheme: "ink", lightBackground: "cream", darkBackground: "charcoal" },
  ];
  each("appearanceField", prefs.appearanceField, saved.map((v) => [v]));
  each("canvasColor", (a, dark) => prefs.canvasColor(prefs.appearanceField(a), dark), [[{}, false], [{}, true], [{ colorTheme: "fern" }, false], [{ colorTheme: "fern" }, true], [{ colorTheme: "paper", darkColorTheme: "fig" }, true], [{ lightBackground: "paper" }, false]]);
  const sidebar = [
    undefined, null, {}, [], "x", { order: ["Home"] }, { order: prefs.SIDEBAR }, { order: [...prefs.SIDEBAR].reverse() }, { order: ["Home", "Home"] }, { order: ["Nope"] }, { order: "Home" }, { collapsed: true }, { collapsed: false },
    { collapsed: "yes" }, { picked: true }, { collapsed: true, picked: true }, { collapsed: ["Chats"] }, { order: ["Chats", "Home"], collapsed: false }, { extra: 1 }, { order: [] }, { hidden: ["Wiki"] },
    { order: prefs.SIDEBAR_USUAL }, { order: [...prefs.SIDEBAR_USUAL, "Wiki"] },
  ];
  each("sidebarField", prefs.sidebarField, sidebar.map((v) => [v]));
  each("sidebarField", prefs.sidebarField, [[{ collapsed: true }, { order: ["Chats", "Home"], collapsed: false }], [{ order: ["Wiki"] }, { order: prefs.SIDEBAR, collapsed: true }], [{ collapsed: false, picked: true }, undefined]]);
  each("validHarnessMigrationNotice", prefs.validHarnessMigrationNotice, [
    [undefined], [null], [{}], [{ version: 1, fromHarness: "pi", fromEngine: "legacy", toHarness: "botkins", toEngine: "botkins", at: NOW }], [{ version: 1, fromHarness: "pi", toHarness: "botkins", at: NOW }],
    [{ version: 2, fromHarness: "pi", toHarness: "botkins", at: NOW }], [{ version: 1, fromHarness: "x", toHarness: "botkins", at: NOW }], [{ version: 1, fromHarness: "pi", toHarness: "botkins", at: "now" }],
    [{ version: 1, fromHarness: "pi", fromEngine: "x", toHarness: "botkins", at: 1 }], [{ version: 1, fromHarness: "pi", toHarness: "botkins", at: 1, extra: 2 }],
  ]);
  const savedHarness = [
    undefined, {}, { harness: "pi" }, { harness: "botkins" }, { harness: "provider" }, { harness: "omp" }, { harness: "copilot" }, { harness: "x" }, { harness: "pi", harnessPicked: true }, { harness: "pi", harnessPicked: false },
    { harness: "botkins", harnessEngine: "legacy" }, { harness: "botkins", harnessEngine: "botkins" }, { harness: "botkins", harnessEngine: "legacy", harnessEnginePicked: true }, { harnessEngine: "x" },
    { harnessDefaultsVersion: 1 }, { harnessDefaultsVersion: 0 }, { harness: "pi", harnessDefaultsVersion: 1 }, { harnessMigrationNotice: { version: 1, fromHarness: "pi", toHarness: "botkins", at: 5 } },
    { harnessMigrationNotice: { nope: true } }, { ompMigrated: true }, { harness: "omp", harnessEngine: "legacy" }, { harness: "pi", harnessEngine: "botkins", harnessEnginePicked: true, harnessPicked: true },
    { harness: "pi", harnessPicked: "yes" }, { harnessEnginePicked: true }, { harnessDefaultsVersion: "1" }, { harnessDefaultsVersion: 2 },
  ];
  for (const isNew of [false, true]) each("resolveLoadedHarnessSettings", prefs.resolveLoadedHarnessSettings, savedHarness.filter((_, at) => !isNew || at < 4).map((v) => [v, { isNew }]));
  each("harnessDefaultsMigrationState", prefs.harnessDefaultsMigrationState, savedHarness.filter((v) => v).map((v) => [v]).concat([[{ harness: "pi", harnessPicked: false }], [{ harness: "pi", harnessPicked: true }]]));
  each("applyHarnessDefaultsMigration", (settings) => { const next = clone(settings); const changed = prefs.applyHarnessDefaultsMigration(next, { now: NOW }); return { changed, settings: next }; }, [
    [{}], [{ harness: "pi" }], [{ harness: "pi", harnessEngine: "legacy" }], [{ harness: "botkins", harnessEngine: "legacy" }], [{ harness: "pi", harnessPicked: true }], [{ harnessDefaultsVersion: 1 }], [{ harness: "provider" }],
  ]);
  const withDefaults = (extra) => ({ clarify: base.clarify, clarificationInstructions: base.clarificationInstructions, ...extra });
  each("clarificationMessage", prefs.clarificationMessage, [{}, { clarify: ["missing"] }, { clarify: [] }, { clarify: ["nope"] }, { clarificationInstructions: "Be brief" }, { clarificationInstructions: "  " }, { clarify: ["ambiguous", "risky"], clarificationInstructions: "x" }, { clarify: ["ambiguous", "ambiguous"] }].map((v) => [withDefaults(v)]));
  each("clarificationMessage", (settings, autonomous) => prefs.clarificationMessage(settings, { autonomous }), [{}, { clarify: ["missing", "changes"] }, { clarify: ["missing", "choices", "changes"], clarificationInstructions: "Mine" }].map((v) => [withDefaults(v), true]));
  each("validateSelection", prefs.validateSelection, [
    [[{ id: "a", models: [{ id: "m1" }] }], { provider: "a", model: "m1" }], [[], {}], [[], null], [[{ id: "a" }], { provider: "a" }], [[{ id: "a", models: [] }], { provider: "a", model: "m" }],
  ]);

  // Each setting with the values it might be sent.
  const keys = [...new Set([...Object.keys(base), "foldTools", "showThinking", "foldThinking", "showUpdates", "onboarded", "linkPreviews", "readAloud", "showRoutineChats", "teamwork", "selfImprovement", "upkeep", "computerUse", "realtimeComputerUse",
    "nativeBrowserPersist", "deviceSimulators", "deviceSimulatorAgentControl", "codeMode", "cacheWarming", "longPromptCache", "continuityShare", "nativeBrowser", "nativeBrowserArgs", "nativeBrowserDisplay", "approval", "clarify",
    "clarificationInstructions", "notifications", "access", "autoSummarize", "toolCallTimeoutMinutes", "compactOnResumeMinutes", "autoCompactPercent", "compactKeepPercent", "selfImprovementMaxChanges", "tasksMax", "tasksPerBot", "repliesMax",
    "decisionSensitivity", "tasksCreatorReviewExisting", "harness", "background", "quickChat", "holdDictate", "proactive", "workspacePrune", "sidebar", "chatDisplay", "carouselOrder", "usageViews", "chatChipOrder", "taskFilters",
    "claudeArtifactModel", "modelMeter", "continuityParts", "harnessEngine", "harnessMigrationNotice", "ompMigrated", "toolLoading", "macTools", "backgroundSync", "sourceRecordTypes", "timezones", "pricing", "orchestrationRules", "appearance", "nope"])];
  const special = {
    approval: ["ask", "read", "assisted", "all", "none"], continuityShare: ["off", "people", "all", "some"], nativeBrowserDisplay: ["auto", "visible", "headless", "x"], clarify: [["ambiguous"], ["ambiguous", "ambiguous"], ["nope"], ["constructor"], ["__proto__"], ["toString"]],
    clarificationInstructions: ["  hi  ", "x".repeat(4000), "x".repeat(4001), "é".repeat(4000)], decisionSensitivity: ["conservative", "balanced", "other"], harness: ["omp", "botkins", "pi", "provider", "copilot", "x"],
    claudeArtifactModel: ["haiku", "sonnet", "opus", "x"], modelMeter: ["auto", "on", "off", "x"], continuityParts: ["on", "off", "x"], harnessEngine: ["botkins", "legacy", "Legacy", "x", "omp", ""], toolLoading: ["auto", "always", "deferred", "x"],
    tasksMax: [0, 5, 100000, 100001, -1, 2.5, "3"], tasksPerBot: [0, 5, 100000, 100001, -1, 2.5, "3"], repliesMax: [0, 5, 10, 1000, 10000, -1, 2.5, "3"], selfImprovementMaxChanges: [1, 3, 10, 11, 0, 2.5],
    autoSummarize: [0, 1, 10, 1000, 100000, -1], toolCallTimeoutMinutes: [0, 15, 240, 241], compactOnResumeMinutes: [4, 5, 60, 1440, 1441], autoCompactPercent: [24, 25, 50, 95, 96, 30, 55], compactKeepPercent: [4, 5, 20, 50, 51, 45],
    harnessMigrationNotice: [null, false, true, 0], ompMigrated: [null, false, true], nativeBrowserArgs: ["", "--foo", "--no-sandbox", "--remote-debugging-port=1", "a b", "--lang=en --mute-audio", "x".repeat(2000)],
    access: [{ allBots: true }, { allBots: false }, { allBots: 1 }, { allBots: true, x: 1 }, {}],
    background: [{ keepRunning: false }, { runAtStartup: true }, { keepRunning: true, runAtStartup: true }, { keepRunning: "x" }, { other: 1 }, {}, null],
    quickChat: [{ enabled: false }, { shortcut: "Alt+Space" }, { shortcut: "Cmd+Shift+K" }, { shortcut: "K" }, { shortcut: "Cmd+" }, { shortcut: "Cmd+A+B" }, { shortcut: "" }, { enabled: "x" }, { x: 1 }, { shortcut: "F5" }, { shortcut: "option+space" }],
    holdDictate: [{ enabled: true }, { key: "fn" }, { key: "x" }, { enabled: "x" }, {}, { key: "right-option", enabled: false }],
    proactive: [{ enabled: true }, { enabled: false }, { x: 1 }, {}],
    workspacePrune: [{ enabled: true }, { enabled: false }, { days: 30 }, { days: 0 }, {}, { x: 1 }],
    notifications: [
      { replies: false }, { routines: false, requests: false }, { reminders: false }, { goalLetters: true }, { quietHours: { enabled: true } }, { quietHours: { from: "22:00", to: "07:00" } }, { quietHours: { from: "25:00" } }, { quietHours: { from: "9:00" } },
      { bots: { mode: "only", ids: ["a", " b ", "a"] } }, { bots: { mode: "x" } }, { bots: { ids: ["a"] } }, { bots: [] }, { bots: null }, { bots: { ids: [1] } }, { bots: { ids: [""] } }, { bots: { ids: ["a\0"] } }, { bots: { ids: "a" } },
      { mutedBots: ["x", "x", " y"] }, { mutedBots: "x" }, { mutedBots: [""] }, { mutedBots: Array.from({ length: 201 }, (_, i) => "b" + i) }, { mutedBots: Array.from({ length: 200 }, (_, i) => "b" + i) }, { extra: 1 }, { replies: "yes" },
      {}, [], null, "x", { bots: { mode: "only" } },
    ],
    pricing: [{ overrides: { m: { input: 1, output: 2 } } }, { overrides: { m: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 3 } } }, { overrides: { m: { input: 1 } } }, { overrides: { m: { input: -1, output: 2 } } }, { overrides: { m: { input: 100001, output: 2 } } },
      { overrides: { m: { input: 100000, output: 0 } } }, { overrides: {} }, {}, { overrides: [] }, { overrides: null }, { overrides: { " ": { input: 1, output: 1 } } }, { overrides: { " m ": { input: 1, output: 1 } } }, { overrides: { m: null } },
      { overrides: { m: { input: 1, output: 1, cacheRead: null } } }, { overrides: { ["x".repeat(201)]: { input: 1, output: 1 } } }, { overrides: { m: { input: "1", output: 1 } } }, []],
    sidebar: [{ order: ["Chats", "Home"] }, { collapsed: true }, { collapsed: false }, { picked: true }, { order: ["x"] }],
    chatDisplay: [{ updates: "hidden" }, { updates: "x" }, { thinking: "hidden" }, { thinking: "shown" }, { work: "full" }, { work: "off" }, { showThinking: false }, { completionPosition: "latest" }, { completionPosition: "x" }, { completionPicked: false }, { completionPicked: "x" }, { foldFinishedSteps: false }, { foldFinishedSteps: "x" }, {}, null, { x: 1 }],
    appearance: [{ theme: "dark" }, { theme: "x" }, { colorTheme: "fern" }, { colorTheme: "x" }, { darkColorTheme: "fig" }, { darkColorTheme: null }, { contrast: 50 }, { contrast: 101 }, { textSize: "large" }, { backdrop: "mesh" }, { thinkingStyle: "x" },
      { font: "lora" }, { font: "system" }, { font: "x" }, { bubble: "#aabbcc" }, { bubble: "#abc" }, { avatarAnimations: false }, { avatarAnimations: 1 }, { lightBackground: "paper" }, { darkBackground: "forest" }, { lightBackground: "x" },
      { lightBackground: "paper", colorTheme: "fig" }, { agentMessages: "bubbles" }, { agentBubble: "#000000" }, {}, [], null, "x"],
    orchestrationRules: [[], [{ id: "r1", name: "Route", enabled: true }], "x", null, {}],
    timezones: [{ home: "UTC" }, { home: "Nope/Zone" }, { work: null }, { home: "Europe/Paris", work: "Asia/Tokyo" }, {}, null, { x: 1 }],
    backgroundSync: [{ enabled: true }, { enabled: false }, {}, null, { x: 1 }],
    sourceRecordTypes: [{ composio: { gmail: ["email"] } }, {}, null, { x: 1 }],
    carouselOrder: [["a", "b"], [], "x", null], usageViews: [["a"], [], null], chatChipOrder: [["a"], [], null], taskFilters: [{}, null, { status: "open" }],
  };
  const typed = [true, "x", null];
  for (const key of keys) {
    const values = [...(special[key] ?? []), ...typed];
    for (const value of values) {
      const call = (settings, patch) => {
        const next = prefs.changeSettings(settings, patch);
        const set = {};
        const gone = [];
        for (const k of new Set([...Object.keys(settings), ...Object.keys(next)])) {
          if (!(k in next)) gone.push(k);
          else if (JSON.stringify(next[k]) !== JSON.stringify(settings[k])) set[k] = next[k];
        }
        return { set, gone };
      };
      record("changeSettings", call, base, { [key]: value });
    }
  }
  for (const patch of [{}, { approval: "all", foldTools: false }, { harness: "pi", harnessEngine: "legacy" }, { autoCompactPercent: 60, compactKeepPercent: 30 }, { compactKeepPercent: 30, autoCompactPercent: 30 }, { "1": 1, a: 2 }, null, undefined, "x", [], ["a"], { macTools: {}, approval: "all" },
    { approval: "all", macTools: {} }, { appearance: { theme: "dark" }, foldTools: "no" }]) {
    const call = (settings, p) => {
      const next = prefs.changeSettings(settings, p);
      const set = {}; const gone = [];
      for (const k of new Set([...Object.keys(settings), ...Object.keys(next)])) { if (!(k in next)) gone.push(k); else if (JSON.stringify(next[k]) !== JSON.stringify(settings[k])) set[k] = next[k]; }
      return { set, gone };
    };
    record("changeSettings", call, base, patch ?? null);
  }
  // On top of settings that are already changed.
  const changed = { ...base, approval: "all", harness: "pi", nativeBrowser: true, harnessEngine: "legacy", notifications: { ...base.notifications, replies: false, bots: { mode: "only", ids: ["a"] } }, tasksMax: 4, autoCompactPercent: 70, compactKeepPercent: 30,
    appearance: { ...base.appearance, colorTheme: "fern", themePicked: true, font: "lora", fontPicked: true }, sidebar: { order: ["Chats", "Home"], collapsed: true, picked: true }, selfImprovementMaxChanges: 4 };
  named.changed = changed;
  const diff = (settings, p) => { const next = prefs.changeSettings(settings, p); const set = {}; const gone = []; for (const k of new Set([...Object.keys(settings), ...Object.keys(next)])) { if (!(k in next)) gone.push(k); else if (JSON.stringify(next[k]) !== JSON.stringify(settings[k])) set[k] = next[k]; } return { set, gone }; };
  for (const patch of [{ selfImprovementMaxChanges: null }, { tasksMax: null }, { decisionSensitivity: null }, { harness: "botkins" }, { harnessEngine: "botkins" }, { appearance: { colorTheme: "fern" } }, { appearance: { font: "lora" } }, { appearance: { font: "system" } },
    { appearance: { lightBackground: "paper" } }, { notifications: { bots: { ids: ["b"] } } }, { notifications: { bots: { mode: "all" } } }, { notifications: { mutedBots: ["z"] } }, { autoCompactPercent: 40 }, { compactKeepPercent: 40 }, { compactKeepPercent: 60 },
    { sidebar: { collapsed: false } }, { sidebar: { order: ["Wiki"] } }, { chatDisplay: { updates: "hidden", foldFinishedSteps: false, thinking: "hidden" } }]) record("changeSettings", diff, changed, patch);

  // The checks that are in other modules.
  // Every key code there could be, behind D, alone and with Option before it: the order they are saved in shows in it.
  const codes = Array.from({ length: 128 }, (_, code) => code);
  const OWN_KEYS = [...codes.flatMap((code) => [`keys:${code}`, `keys:${code}+58`, `keys:${code}+60`]), "keys:2+58+59+60+55", "keys:2+58+59+60", "keys:60+59+58+55", "keys:62+54+61+60+56", "keys:58+58", "keys:058", "keys:0058", "keys:+58", "keys:58+", "keys:58 ", "keys:", "keys", "KEYS:58", "keys:5٨", "keys:-58", "keys:122+2", "keys:122+120", "keys:122+56", "keys:999"];
  each("holdDictateField", hold.holdDictateField, [[undefined], [undefined, undefined], ...PROBES.map((v) => [v, hold.defaultHoldDictate()]), [{ enabled: true, key: "fn" }, { enabled: false, key: "f5" }], [{ key: "f5" }, { enabled: true, key: "fn" }], ...OWN_KEYS.flatMap((key) => [[{ key }], [undefined, { enabled: true, key }], [{ holdKey: key }, { enabled: true, key: "keys:58+2" }]])]);
  each("defaultHoldDictate", hold.defaultHoldDictate, [[]]);
  each("proactiveField", proactive.proactiveField, [[undefined, proactive.defaultProactive], ...PROBES.map((v) => [v, proactive.defaultProactive])]);
  each("defaultProactive", () => proactive.defaultProactive, [[]]);
  each("workspacePruneField", prune.workspacePruneField, [[undefined, prune.defaultWorkspacePrune], ...PROBES.map((v) => [v, prune.defaultWorkspacePrune]), [{ enabled: true, days: 30 }, prune.defaultWorkspacePrune]]);
  each("defaultWorkspacePrune", () => prune.defaultWorkspacePrune, [[]]);
  each("autoSummarizeField", summaries.autoSummarizeField, PROBES.map((v) => [v]));
  each("maxChangesField", climber.maxChangesField, PROBES.map((v) => [v]));
  each("harnessField", harness.harnessField, [...PROBES.map((v) => [v]), ["botkins"], ["pi"], ["provider"], ["copilot"], ["omp"], ["Botkins"]]);
  each("validateExtraChromiumArgs", chromium.validateExtraChromiumArgs, [...PROBES.map((v) => [v]), ["--foo --bar=1"], ["--no-sandbox"], ["--disable-web-security"], ["--user-data-dir=/x"], ["--foo\n--bar"], ["--lang=en-US"], ["a"], ["--remote-debugging-pipe"], ["--proxy-server=x"], ["--unknown-flag"], ["--ENABLE-FEATURES=x"], ["--headless=new"], ["--window-size=800,600"]]);
  if (mactools.macToolsField) each("macToolsField", mactools.macToolsField, [...PROBES.map((v) => [v]), [{ imessage: "read", mail: "interact" }], [{ imessage: "x" }], [{ other: "read" }], [{ imessage: "off" }]]);
  const rule = (extra = {}) => ({ id: "r1", preferredModel: "anthropic/claude-opus", ...extra });
  const stamped = rule({ by: { kind: "bot", id: "b9", name: "Old" }, updatedAt: 5 });
  each("orchestrationRules", (value, previous, restore) => orchestration.orchestrationRules(value, { previous, restore, author: { id: "u1", name: "Pat" } }), [
    [[], [], false], [[], [], true], ["x", [], false], [null, [], false], [{}, [], false], [Array.from({ length: 65 }, (_, i) => rule({ id: "r" + i })), [], false],
    [[rule()], [], false], [[rule()], [], true], [[rule(), rule()], [], false], [[rule({ id: "" })], [], false], [[rule({ id: "a b" })], [], false], [[rule({ id: 5 })], [], false], [[1], [], true], [[null], [], false], [[[]], [], false], [[{}], [], false],
    [[rule({ enabled: false })], [], false], [[rule({ enabled: "no" })], [], false], [[rule({ extra: 1 })], [], false], [[rule({ allowedEfforts: ["low", "high"] })], [], false], [[rule({ allowedEfforts: [] })], [], false],
    [[rule({ allowedEfforts: ["low", "low"] })], [], false], [[rule({ allowedEfforts: "low" })], [], false], [[rule({ allowedEfforts: ["x".repeat(21)] })], [], false], [[rule({ allowedEfforts: Array.from({ length: 33 }, (_, i) => "e" + i) })], [], false],
    [[rule({ role: "task" })], [], false], [[rule({ role: "nope" })], [], false], [[rule({ model: "m", family: "f" })], [], false], [[rule({ model: "m" })], [], false], [[rule({ preferredModel: "nomodel" })], [], false], [[rule({ preferredModel: "/x" })], [], false],
    [[rule({ defaultEffort: "high" })], [], false], [[rule({ defaultEffort: "high", allowedEfforts: ["low"] })], [], false], [[{ id: "r1", role: "task" }], [], false], [[rule({ provider: "x".repeat(161) })], [], false], [[rule({ botId: "b1", workType: "w", provider: "p", family: "f" })], [], false],
    [[rule()], [rule()], false], [[rule()], [stamped], false], [[rule({ enabled: false })], [stamped], false], [[stamped], [], true], [[stamped], [], false], [[rule({ by: { kind: "bot", id: "b9", name: "x".repeat(100) }, updatedAt: 5 })], [], true],
    [[rule({ by: { kind: "user", id: "b9" }, updatedAt: 5 })], [], true], [[rule({ by: { kind: "bot", id: "b9" }, updatedAt: 1.5 })], [], true], [[rule({ by: { kind: "bot", id: "b9", name: 5 }, updatedAt: 5 })], [], true], [[rule({ by: { kind: "bot", id: "b 9" }, updatedAt: 5 })], [], true],
  ]);
}

// ── quick chat, hold-to-dictate, starting at login ──────────────────────────────────────────────
{
  const { each } = recorder("quick_chat");
  const keys = ["Alt+Space", "alt+space", "Option+Space", "Cmd+Shift+Space", "cmd+shift+k", "CommandOrControl+Alt+Space", "Ctrl+Alt+Delete", "F5", "f12", "F24", "F25", "F0", "Shift+F1", "Space", "K", "Alt", "Alt+", "+", "Alt+Alt+K", "Alt+K+L", "Alt + K",
    " Alt+Space ", "", "   ", "Super+K", "Win+K", "Meta+K", "Control+Shift+Plus", "Alt+-", "Alt+Minus", "Alt+`", "Alt+[", "Alt+ñ", "Alt+1", "Alt+10", "Shift+Alt+Cmd+Ctrl+Super+A", "Cmd+Cmd+A", "alt+PAGEUP", "Alt+Esc", "Alt+Return", "Alt+Up", "alt+f1", "Alt+F1", "Option+Opt+K", "CmdOrCtrl+K",
    "Alt+\u00a0K", "Alt+K\n"];
  each("normalizeAccelerator", quick.normalizeAccelerator, [...keys.map((v) => [v]), [null], [undefined], [5], [{}], [[]], [true]]);
  each("formatShortcutLabel", quick.formatShortcutLabel, ["darwin", "win32", "linux"].flatMap((p) => ["Alt+Space", "CommandOrControl+Shift+Space", "Command+K", "Control+K", "Super+K", "Alt+Shift+F5"].map((k) => [k, p])));
  each("defaultQuickChat", quick.defaultQuickChat, [[]]);
  const fields = [undefined, null, {}, [], "x", 5, true, { enabled: false }, { enabled: true }, { enabled: "x" }, { enabled: null }, { shortcut: "Cmd+K" }, { shortcut: "K" }, { shortcut: null }, { shortcut: 5 }, { shortcut: "" }, { enabled: false, shortcut: "Cmd+K" }, { x: 1 }, { enabled: true, x: 1 }];
  const currents = [undefined, {}, { enabled: false, shortcut: "Cmd+K" }, { enabled: true, shortcut: "bad" }, { enabled: "x", shortcut: 5 }];
  for (const c of currents) each("quickChatField", quick.quickChatField, fields.map((v) => [v, c]));
  each("quickChatPresets", () => quick.QUICK_CHAT_PRESETS, [[]]);
}
{
  const { each } = recorder("startup");
  const fields = [undefined, null, {}, [], "x", 5, true, { keepRunning: false }, { keepRunning: true }, { runAtStartup: true }, { runAtStartup: false }, { keepRunning: "x" }, { runAtStartup: null }, { keepRunning: false, runAtStartup: true }, { other: 1 }, { keepRunning: undefined }];
  const currents = [undefined, null, {}, { keepRunning: false, runAtStartup: true }, { keepRunning: true, runAtStartup: false }, { keepRunning: 0, runAtStartup: 1 }, { keepRunning: false }, "x"];
  for (const c of currents) each("backgroundField", startup.backgroundField, fields.map((v) => [v, c]));
  each("launchAgent", startup.launchAgent, [["/Applications/Botkins.app/Contents/MacOS/Botkins"], ["/x/a&b<c>.app"], [""]]);
  each("autostartEntry", startup.autostartEntry, [["/opt/botkins/botkins", "Botkins"], ['/opt/my "app"/b', "Botkins"], ["/opt/$x/`y`/\\z", "Botkins"]]);
  each("startedHidden", startup.startedHidden, [[["a", "--hidden"]], [["a"]], [[]]]);
}

// ── looks ───────────────────────────────────────────────────────────────────────────────────────
{
  const { each, record } = recorder("looks");
  const face = "face-" + "ab12".repeat(16);
  const probes = [undefined, null, {}, [], "x", 5, { head: "sprig" }, { head: "sprig", palette: "original" }, { head: "nope", palette: "original" }, { head: face, palette: "original" }, { head: "face-" + "AB".repeat(32), palette: "original" }, { head: "face-abc", palette: "original" },
    { head: "sprig", palette: "x" }, { head: "sprig", palette: "fig", eyes: "wink" }, { head: "sprig", palette: "fig", eyes: "oval" }, { head: "sprig", palette: "fig", eyes: null }, { head: "sprig", palette: "fig", eyes: "x" }, { head: "sprig", palette: "fig", eyes: 5 },
    { head: "sprig", palette: "fig", colors: ["#fff", "#fff", "#fff", "#fff"] }, { head: "sprig", palette: "custom" }, { head: "sprig", palette: "custom", colors: [] }, { head: "sprig", palette: "custom", colors: ["#3E4F86", "#e0b354", "#E8ECF6", "#151a2e"] },
    { head: "sprig", palette: "custom", colors: ["#3e4f86", "#e0b354", "#e8ecf6"] }, { head: "sprig", palette: "custom", colors: ["#3e4f86", "#e0b354", "#e8ecf6", "#151a2e", "#000000"] }, { head: "sprig", palette: "custom", colors: ["#3e4f86", "#e0b354", "#e8ecf6", "red"] },
    { head: "sprig", palette: "custom", colors: ["#3e4f86", "#e0b354", "#e8ecf6", 5] }, { head: "sprig", palette: "custom", eyes: "button", colors: ["#3e4f86", "#e0b354", "#e8ecf6", "#151a2e"], extra: 1 }, { head: "sprig", palette: "custom", colors: "x" },
    ...looks.HEADS.map((head) => ({ head, palette: "original" })), ...looks.PALETTES.map((palette) => ({ head: "pip", palette })), ...looks.EYES.map((eyes) => ({ head: "pip", palette: "honey", eyes }))];
  each("cleanLook", looks.cleanLook, probes.map((v) => [v]));
  each("lookField", looks.lookField, probes.slice(0, 34).map((v) => [v]));
  each("templateLook", looks.templateLook, [[undefined], [{}], [{ look: { head: "pip", palette: "fig" } }], [{ look: { head: "x", palette: "fig" } }], [null]]);
  const ids = ["", "a", "bot-1", "9f1c3c9e-1111-4222-8333-444455556666", "ünï", "😀", "a😀b", "x".repeat(300), "0", "1", "2"];
  each("nextLook", looks.nextLook, ids.map((id) => [id]));
  each("nextLook", looks.nextLook, ids.map((id) => [id, [{ head: "beacon" }, { head: "crumb" }, null, {}, { head: "beacon" }]]));
  each("nextLook", looks.nextLook, ids.map((id) => [id, looks.HEADS.map((head) => ({ head }))]));
  each("nextLook", looks.nextLook, ids.map((id) => [id, looks.HEADS.slice(0, 8).map((head) => ({ head }))]));
  each("heads", () => ({ heads: looks.HEADS, caps: looks.headCapabilities, palettes: looks.PALETTES, eyes: looks.EYES }), [[]]);
  const migrate = (state, saved) => { const copy = clone(state); const changed = looks.migrateLooks(copy, saved); return { changed, bots: copy.bots }; };
  const heads = looks.HEADS;
  each("migrateLooks", migrate, [
    [{ bots: [] }, {}], [{ bots: [{ id: "a" }, { id: "b" }, { id: "c" }] }, {}], [{ bots: [{ id: "a", look: { head: "pip", palette: "fig" } }, { id: "b" }] }, {}], [{ bots: [{ id: "a", look: { head: "bad" } }, { id: "b" }] }, {}],
    [{ bots: [{ id: "a" }, { id: "b" }] }, { a: { head: "luna", palette: "honey" }, b: { head: "bad" } }], [{ bots: [{ id: "a", look: { head: "pip", palette: "fig", eyes: "oval", extra: 1 } }] }, {}], [{ bots: Array.from({ length: 30 }, (_, i) => ({ id: "bot-" + i })) }, {}],
    [{ bots: [{ id: "a" }] }, undefined], [{}, {}], [{ bots: [{ id: "a", look: { head: "pip", palette: "fig" } }, { id: "b", look: { head: "pip", palette: "fig" } }, { id: "c" }] }, {}], [{ bots: [{ id: "a" }] }, { a: { head: "pip", palette: "custom", colors: ["#AAAAAA", "#bbbbbb", "#cccccc", "#dddddd"] } }],
    [{ bots: [{ id: "a", look: { head: "clover", palette: "fig" } }, { id: "b", look: { head: "sprig", palette: "original" }, oldLook: { head: "luna", palette: "fig" } }, { id: "c", oldLook: null, look: { head: "luna", palette: "original", eyes: "wink" }, name: "C" }] }, {}],
  ]);
  void heads; void record;
}

// ── template bundles and templates ──────────────────────────────────────────────────────────────
{
  const { each, record } = recorder("templates");
  const skill = (extra = {}) => ({ name: "weekly-review", description: "Review the week.", instructions: "Look at the week.\nSummarise it.", ...extra });
  const routine = (extra = {}) => ({ name: "Morning", instructions: "Say good morning.", cadence: { kind: "daily", time: "08:00" }, ...extra });
  const bundles = [
    undefined, null, {}, [], "x", { skills: [skill()] }, { routines: [routine()] }, { skills: [skill()], routines: [routine()] }, { skills: [] }, { skills: "x" }, { skills: [skill()], extra: 1 }, { skills: Array.from({ length: 9 }, (_, i) => skill({ name: "s" + i })) },
    { skills: Array.from({ length: 8 }, (_, i) => skill({ name: "s" + i })) }, { skills: [skill(), skill()] }, { skills: [skill(), skill({ name: "WEEKLY-REVIEW" })] }, { skills: [skill({ name: "Bad" })] }, { skills: [skill({ name: "constructor" })] }, { skills: [skill({ name: "tostring" })] },
    { skills: [skill({ name: "nul" })] }, { skills: [skill({ name: "com1" })] }, { skills: [skill({ name: "a".repeat(64) })] }, { skills: [skill({ name: "a".repeat(65) })] }, { skills: [skill({ name: "-a" })] }, { skills: [skill({ name: 5 })] }, { skills: [skill({ extra: 1 })] },
    { skills: [skill({ description: "" })] }, { skills: [skill({ description: "x".repeat(600) })] }, { skills: [skill({ description: "x".repeat(601) })] }, { skills: [skill({ description: "a\u0007b" })] }, { skills: [skill({ description: "a\u200bb" })] }, { skills: [skill({ description: "a\nb" })] },
    { skills: [skill({ instructions: "a\tb\nc" })] }, { skills: [skill({ instructions: "a\rb" })] }, { skills: [skill({ instructions: "a\u2028b" })] }, { skills: [skill({ instructions: "a\u00adb" })] }, { skills: [skill({ instructions: "a\ufeffb" })] }, { skills: [skill({ instructions: "   " })] },
    { skills: [skill({ instructions: "x".repeat(12000) })] }, { skills: [skill({ instructions: "x".repeat(12001) })] }, { skills: [skill({ instructions: "  padded  " })] }, { skills: [skill({ instructions: "\u0085" })] }, { skills: [skill({ description: "e\u0301" })] },
    { skills: [5] }, { skills: [null] }, { skills: [[]] },
    { routines: [routine({ cadence: { kind: "weekdays", time: "09:30" } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [3, 1] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [] } })] },
    { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [1, 1] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [7] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [0, 1, 2, 3, 4, 5, 6] } })] },
    { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [0, 1, 2, 3, 4, 5, 6, 0] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "09:30", days: [1.5] } })] }, { routines: [routine({ cadence: { kind: "weekly", time: "09:30" } })] },
    { routines: [routine({ cadence: { kind: "daily", time: "24:00" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "9:00" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "09:60" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "٠٩:٠٠" } })] },
    { routines: [routine({ cadence: { kind: "monthly", time: "09:00" } })] }, { routines: [routine({ cadence: { kind: "daily", time: "09:00", days: [1] } })] }, { routines: [routine({ cadence: null })] }, { routines: [routine({ cadence: "daily" })] }, { routines: [routine({ cadence: [] })] },
    { routines: [routine({ name: "a/b" })] }, { routines: [routine({ name: "a\\b" })] }, { routines: [routine({ name: "." })] }, { routines: [routine({ name: ".." })] }, { routines: [routine({ name: "Constructor" })] }, { routines: [routine({ name: "x".repeat(80) })] }, { routines: [routine({ name: "x".repeat(81) })] },
    { routines: [routine({ name: "" })] }, { routines: [routine({ instructions: "/clear" })] }, { routines: [routine({ instructions: " /clear" })] }, { routines: [routine({ instructions: "x".repeat(4001) })] }, { routines: [routine({ active: true })] }, { routines: [routine({ active: false })] },
    { routines: [routine({ active: "yes" })] }, { routines: [routine({ active: null })] }, { routines: [routine({ extra: 1 })] }, { routines: [routine(), routine()] }, { routines: [routine(), routine({ name: "MORNING" })] }, { routines: [routine(), routine({ name: "Evening" })] },
    { skills: [skill({ instructions: "x".repeat(12000), name: "a" }), skill({ instructions: "x".repeat(12000), name: "b" }), skill({ instructions: "x".repeat(12000), name: "c" }), skill({ instructions: "x".repeat(12000), name: "d" }), skill({ instructions: "x".repeat(12000), name: "e" }), skill({ instructions: "x".repeat(12000), name: "f" })] },
    { skills: [skill({ name: "ﬁ", description: "d", instructions: "i" }), skill({ name: "fi" })] }, { skills: [skill({ name: "a" }), skill({ name: "a" })] },
  ];
  for (const active of [false, true]) each("templateBundle", (b, a) => bundle.templateBundle(b, { active: a }), bundles.filter((b) => !active || b === undefined || b?.routines).map((b) => [b, active]));
  const requires = [{ skills: ["a@1.2.3"] }, { skills: ["a@^1.2.3", "b@~0.1.0"] }, { packs: ["p@1.0.0"], plugins: ["x@2.0.0"] }, {}, [], null, "x", { skills: [] }, { skills: "a@1.2.3" }, { skills: ["a"] }, { skills: ["a@1.2"] }, { skills: ["a@01.2.3"] }, { skills: ["A@1.2.3"] }, { skills: ["a@1.2.3", "a@2.0.0"] },
    { skills: Array.from({ length: 33 }, (_, i) => "s" + i + "@1.0.0") }, { skills: Array.from({ length: 32 }, (_, i) => "s" + i + "@1.0.0") }, { extra: ["a@1.0.0"] }, { skills: [5] }, { skills: ["a@1.2.3\n"] }, { skills: ["a@٠.٢.٣"] }];
  each("templateRequires", bundle.templateRequires, requires.map((r) => [r]));
  const file = (extra = {}) => ({ format: "botkins.bot-template", version: 1, name: "Bot", role: "Helper", instructions: "Help.", ...extra });
  const datas = [file(), file({ version: 2, bundle: { skills: [skill()] } }), file({ version: 2 }), file({ bundle: { skills: [skill()] } }), file({ version: 3, requires: { skills: ["a@1.0.0"] } }), file({ version: 3, bundle: { routines: [routine({ active: true })] } }), file({ version: 3 }), file({ version: 3, extra: 1, requires: { skills: ["a@1.0.0"] } }),
    file({ version: 4 }), file({ version: 0 }), file({ version: "1" }), file({ version: undefined }), file({ extra: 1 }), file({ version: 2, extra: 1, bundle: { skills: [skill()] } }), file({ version: 1, summary: "s", look: { head: "pip", palette: "fig" } }), file({ version: 2.0, bundle: { skills: [skill()] } })];
  for (const versions of [[1, 2, 3], [1, 2], [3]]) each("templateFileBundle", (d, v) => bundle.templateFileBundle(d, v), datas.map((d) => [d, versions]));
  each("storedBundle", bundle.storedBundle, [[undefined], [null], [{ skills: [skill()] }], [{ routines: [routine({ active: true }), routine({ name: "B" })] }], [{ skills: [skill()], routines: [routine({ active: true })] }]]);
  each("templateForReader", bundle.templateForReader, [[{ bundle: { skills: [] } }, 2], [{ bundle: { skills: [] } }, 1], [{ bundle: { skills: [] } }, undefined], [{}, 1], [{ bundle: null }, 1]]);
  const bots = [{ id: "b1", bundle: { skills: [skill()] } }, { id: "b1", bundle: { routines: [routine()] } }, { id: "b1" }, { id: "b1", bundle: { skills: [] } }, null];
  const chat = (extra = {}) => ({ id: "c1", botId: "b1", schedules: [{ fromTemplate: true, routine: true, name: "Morning", prompt: "Say good morning.", cadence: { kind: "daily", time: "08:00" } }], ...extra });
  const chatLists = [[], [chat()], [chat({ botId: "b2" })], [chat({ schedules: [{ fromTemplate: true, routine: true, name: "Morning", prompt: "Hi", cadence: { kind: "once" } }] })], [chat({ schedules: [{ routine: true, name: "M", prompt: "Hi", cadence: { kind: "daily", time: "08:00" } }] })],
    [chat({ schedules: [{ fromTemplate: true, routine: true, script: "x", name: "M", prompt: "Hi", cadence: { kind: "daily", time: "08:00" } }] })], [chat({ createdBy: "p1" })], [chat({ schedules: [{ fromTemplate: true, routine: true, createdBy: "p2", name: "M", prompt: "Hi", cadence: { kind: "daily", time: "08:00" } }], createdBy: "p1" })],
    [chat(), chat({ id: "c2" })], [chat({ schedules: undefined })]];
  bots.slice(0, 3).forEach((bot) => chatLists.forEach((chats, at) => { for (const person of at >= 6 ? ["owner", "p1"] : ["owner"]) record("currentBotBundle", bundle.currentBotBundle, bot, chats, person); }));
  record("currentBotBundle", bundle.currentBotBundle, null, [], "owner");

  const fieldsOf = [null, undefined, [], "x", {}, { name: "A", role: "R", instructions: "I" }, { name: "A", role: "R", instructions: "I", summary: "S" }, { name: " A ", role: " R ", instructions: " I ", summary: " S " }, { name: "A", role: "R", instructions: "I", look: { head: "pip", palette: "fig", eyes: "wink" } },
    { name: "A", role: "R", instructions: "I", look: { head: "bad" } }, { name: "A", role: "R", instructions: "I", avatar: "x" }, { name: "A", role: "R", instructions: "I", bundle: { skills: [skill()] } }, { name: "A", role: "R", instructions: "I", bundle: { routines: [routine({ active: true })] } },
    { name: "A", role: "R", instructions: "I", version: 3, bundle: { routines: [routine({ active: true })] } }, { name: "A", role: "R", instructions: "I", requires: { skills: ["a@1.0.0"] } }, { name: "A", role: "R", instructions: "I", version: 3, requires: { skills: ["a@1.0.0"] } },
    { name: "A", role: "R", instructions: "I", requires: {} }, { name: "A", role: "R", instructions: "I", requires: null }, { name: "", role: "R", instructions: "I" }, { name: "x".repeat(48), role: "R", instructions: "I" }, { name: "x".repeat(49), role: "R", instructions: "I" }, { name: 5, role: "R", instructions: "I" },
    { name: "A", role: "", instructions: "I" }, { name: "A", role: "x".repeat(91), instructions: "I" }, { name: "A", role: "R", instructions: "" }, { name: "A", role: "R", instructions: "x".repeat(30000) }, { name: "A", role: "R", instructions: "x".repeat(30001) }, { name: "A", role: "R" },
    { name: "A", role: "R", instructions: "I", summary: "x".repeat(240) }, { name: "A", role: "R", instructions: "I", summary: "x".repeat(241) }, { name: "A", role: "R", instructions: "I", summary: 5 }, { name: "A", role: "R", instructions: "I", summary: "" }, { name: "A", role: "R", instructions: "I", summary: "  " },
    { name: "A", role: "R", instructions: "I", bundle: null }, { name: "A", role: "R", instructions: "I", bundle: {} }];
  each("templateFields", templates.templateFields, fieldsOf.map((v) => [v]));
  each("templateFile", templates.templateFile, [[{ name: "A", role: "R", instructions: "I" }], [{ name: "A", role: "R", instructions: "I", summary: "S", look: { head: "pip", palette: "fig" } }], [{ name: "A", role: "R", instructions: "I", bundle: { skills: [skill()] } }], [{ name: "A", role: "R", instructions: "I", summary: "" }], [{ name: "A", role: "R", instructions: "I", bundle: {} }]]);
  const texts = [JSON.stringify(file()), JSON.stringify(file({ version: 2, bundle: { skills: [skill()] } })), JSON.stringify(file({ format: "commander.bot-template" })), JSON.stringify(file({ format: "x" })), JSON.stringify(file({ version: 3, requires: { skills: ["a@1.0.0"] } })), JSON.stringify(file({ version: 3, bundle: { routines: [routine({ active: true })] } })),
    "", "{", "[]", "null", "5", '"x"', "{}", JSON.stringify(file({ instructions: "x".repeat(300000) })), " " + JSON.stringify(file()) + "\n", JSON.stringify(file({ name: "" })), JSON.stringify(file({ look: { head: "pip", palette: "fig" }, summary: "About" })), JSON.stringify([file()]),
    JSON.stringify(file({ instructions: "é".repeat(100000) })), JSON.stringify(file({ instructions: "é".repeat(140000) })), "{\"format\":\"botkins.bot-template\",\"version\":1,\"name\":\"A\",\"role\":\"R\",\"instructions\":\"I\",\"name\":\"B\"}"];
  for (const versions of [[1, 2, 3], [1, 2], [3]]) each("parseTemplateFile", (t, v) => templates.parseTemplateFile(t, v), texts.slice(0, versions.length === 3 ? texts.length : 8).map((t) => [t, versions]));
  each("parseTemplateFile", templates.parseTemplateFile, [[5], [null], [undefined]]);

  // A saved template list and what the operations on it do. Ids and times are made up so the answers are the same each time.
  const crypto = await import("node:crypto");
  let counter = 0;
  const ws = (list = [], bots = [{ id: "b1", name: "Bot One", role: "Helper", instructions: "Help.", summary: "Sum", look: { head: "pip", palette: "fig" } }], chats = []) => ({
    state: { templates: clone(list), bots: clone(bots), chats: clone(chats) }, save() {}, bot(id) { const b = this.state.bots.find((x) => x.id === id); if (!b) throw new Error("Unknown bot"); return b; },
    bundleForBot(bot, person = "owner") { return bundle.currentBotBundle(bot, this.state.chats, person); },
  });
  const run = (setup, act) => {
    const w = ws(...setup);
    const t = new templates.Templates(w);
    const real = crypto.randomUUID;
    let result;
    try { result = act(t, w); } catch (error) { return { error: String(error.message), templates: w.state.templates }; }
    void real;
    return { result: result === undefined ? null : result, templates: w.state.templates.map((x) => ({ ...x, id: x.id.length === 36 ? "UUID" : x.id })) };
  };
  void counter;
  const many = Array.from({ length: 200 }, (_, i) => ({ id: "t" + i, name: "N" + i, role: "R", summary: "", instructions: "I", source: "saved", createdAt: i }));
  named.many = many;
  const some = [{ id: "t1", name: "One", role: "R", summary: "", instructions: "I", source: "saved", createdAt: 1 }, { id: "t2", name: "Two: <b>", role: "R", summary: "S", instructions: "I", source: "imported", from: "f.json", createdAt: 2, bundle: { skills: [skill()] } }];
  const norm = (r) => JSON.parse(JSON.stringify(r).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "UUID"));
  const ops = [
    ["get", [some], (t) => t.get("t1")], ["get missing", [some], (t) => t.get("zz")], ["saveFromBot", [some], (t) => t.saveFromBot("b1")], ["saveFromBot named", [some], (t) => t.saveFromBot("b1", "  Custom  ")], ["saveFromBot blank", [some], (t) => t.saveFromBot("b1", "   ")],
    ["saveFromBot unknown", [some], (t) => t.saveFromBot("nope")], ["saveFromBot toolong", [some], (t) => t.saveFromBot("b1", "x".repeat(49))], ["saveFromBot number", [some], (t) => t.saveFromBot("b1", 5)], ["saveFromBot full", [many], (t) => t.saveFromBot("b1")],
    ["rename", [some], (t) => t.rename("t1", "  New  ")], ["rename bad", [some], (t) => t.rename("t1", "")], ["rename missing", [some], (t) => t.rename("zz", "x")], ["rename long", [some], (t) => t.rename("t1", "x".repeat(49))],
    ["remove", [some], (t) => t.remove("t1")], ["remove missing", [some], (t) => t.remove("zz")],
    ["exportText template", [some], (t) => t.exportText({ templateId: "t2" })], ["exportText missing", [some], (t) => t.exportText({ templateId: "zz" })], ["exportText bot", [some], (t) => t.exportText({ botId: "b1" })], ["exportText none", [some], (t) => t.exportText()], ["exportText unknown bot", [some], (t) => t.exportText({ botId: "x" })],
    ["exportText name chars", [[{ id: "t9", name: 'a/b\\c:d*e?f"g<h>i|j\u0001k  l', role: "R", instructions: "I", summary: "" }]], (t) => t.exportText({ templateId: "t9" })], ["exportText name only chars", [[{ id: "t9", name: "///", role: "R", instructions: "I" }]], (t) => t.exportText({ templateId: "t9" })],
    ["exportText nbsp", [[{ id: "t9", name: "a\u00a0\u00a0b\tc", role: "R", instructions: "I" }]], (t) => t.exportText({ templateId: "t9" })],
    ["exportText unicode", [[{ id: "t9", name: "Ünï ✓ 😀", role: "R", instructions: "I\nJ \u2028 \"q\"", summary: "S" }]], (t) => t.exportText({ templateId: "t9" })],
    ["importText", [some], (t) => t.importText({ name: "/a/b/c.json", text: JSON.stringify(file()) })], ["importText win", [some], (t) => t.importText({ name: "C:\\x\\y.json", text: JSON.stringify(file()) })], ["importText noname", [some], (t) => t.importText({ text: JSON.stringify(file()) })],
    ["importText blank name", [some], (t) => t.importText({ name: "  ", text: JSON.stringify(file()) })], ["importText trailing slash", [some], (t) => t.importText({ name: "dir/", text: JSON.stringify(file()) })], ["importText long name", [some], (t) => t.importText({ name: "n".repeat(300), text: JSON.stringify(file()) })],
    ["importText emoji name", [some], (t) => t.importText({ name: "a".repeat(118) + "😀", text: JSON.stringify(file()) })],
    ["importText bundle", [some], (t) => t.importText({ name: "x.json", text: JSON.stringify(file({ version: 2, bundle: { routines: [routine()] } })) })], ["importText v3 bundle", [some], (t) => t.importText({ name: "x.json", text: JSON.stringify(file({ version: 3, bundle: { routines: [routine({ active: true })] } })) })],
    ["importText v3 requires", [some], (t) => t.importText({ name: "x.json", text: JSON.stringify(file({ version: 3, requires: { skills: ["a@1.0.0"] } })) })], ["importText empty", [some], (t) => t.importText({ text: "  " })], ["importText none", [some], (t) => t.importText()], ["importText number", [some], (t) => t.importText({ text: 5 })],
    ["importText big", [some], (t) => t.importText({ text: "x".repeat(262145) })], ["importText bad", [some], (t) => t.importText({ text: "{" })], ["importText full", [many], (t) => t.importText({ text: JSON.stringify(file()) })],
  ];
  for (const [label, setup, act] of ops) {
    const w = run(setup, act);
    const n = norm(w);
    (files.templates ??= []).push({ fn: "operation", label, setup: shrink(clone(setup)), ...(n.templates && n.templates.length > 50 ? { ...n, templates: { count: n.templates.length, first: n.templates[0] } } : n) });
  }
}

// ── agents helpers ──────────────────────────────────────────────────────────────────────────────
{
  const { each, record } = recorder("agents");
  each("instructionsField", agents.instructionsField, [...PROBES.map((v) => [v]), ["x".repeat(30000)], ["x".repeat(30001)], ["é".repeat(30000)], ["  hi  "], [undefined]]);
  each("summaryField", agents.summaryField, [...PROBES.map((v) => [v]), ["x".repeat(240)], ["x".repeat(241)], ["  hi  "], [undefined]]);
  each("bubbleColorField", agents.bubbleColorField, [...PROBES.map((v) => [v]), ["#AABBCC"], [" #aabbcc "], ["#abc"], ["#gggggg"], [undefined], ["#aabbccd"]]);
  const roles = [undefined, null, "", "  ", "Plans the day.", "Plans the day. Then more.", "Plans the day! Then more.", "Short", "x".repeat(61), "a ".repeat(40), "Writes release notes for the product team that ships every week and wants them tidy", "Reviews code, tests it, and reports",
    "Does a thing: with detail that goes on and on and on past the limit of sixty chars", "Does a thing (with detail) that goes on and on and on past the limit of sixty chars", "An agent - with a long dash and detail that goes on and on and on past sixty chars", "An agent — with an em dash and detail that goes on and on and on past sixty chars",
    "ab, and detail that goes on and on and on past the sixty character limit here", "a b to c d e f g h i j k l m n o p q r s t u v w x y z a b c d e f g", "Helps with a long description that has no break points at all and just keeps going forever and ever on",
    "Helps who wants it with a long description that has no break points at all and just keeps going forever", "Hi.\nNext", "Hi.\u00a0Next", "...", 5, ["a", "b"], "x. y", "Plans for a very long time and never ends to the point where it must be clipped by the clip function ok", "é".repeat(100), "😀 ".repeat(50)];
  each("roleFrom", agents.roleFrom, [...roles.map((r) => [r, "Fallback"])]);
  each("migrateAgents", (state) => { const copy = clone(state); agents.migrateAgents(copy); return copy; }, [
    [{ bots: [] }], [{ bots: [{ id: "a", hidden: true }, { id: "b", hidden: true }] }], [{ bots: [{ id: "a" }, { id: "b", sectionId: "s1" }, { id: "c", sectionId: "gone" }], sections: [{ id: "s1", name: "S" }] }], [{ bots: [{ id: "a", sectionId: "s" }], sections: [] }],
    [{ bots: [{ id: "a", hidden: false }], sections: [{ id: "s" }] }], [{ bots: [{ id: "a", sectionId: 5 }], sections: [{ id: 5 }] }], [{ bots: [{ id: "a" }, { id: "b", sectionId: null }, { id: "c", sectionId: "" }] }],
  ]);
  void record;
}

// ── a workspace's settings as they are opened ───────────────────────────────────────────────────
{
  const { record } = recorder("boot");
  const engines = await load("harness/engines.mjs");
  const sync = await load("background-sync.mjs");
  const settingsSync = await load("link/settings-sync.mjs");
  const taskFactory = await load("link/task-factory.mjs");
  const timeLocation = await load("time-location.mjs");
  const S = prefs;
  // The settings part of the constructor in desktop/workspace.mjs, as it is written there.
  const openState = (input, { isNew = false, nativeBrowserDefault = false, canDownload = true, mainEngine = false } = {}) => {
    const state = clone(input);
    state.bots ??= []; state.chats ??= []; state.runs ??= [];
    const savedSettings = state.settings ? { ...state.settings } : {};
    const loadedInUse = !isNew && (savedSettings.onboarded === true || (state.chats?.length ?? 0) > 0);
    const savedNativeBrowser = savedSettings.nativeBrowser;
    const savedNativeBrowserPicked = savedSettings.nativeBrowserPicked;
    state.settings = { ...structuredClone(S.defaultSettings), ...state.settings, appearance: S.appearanceField(state.settings?.appearance) };
    if (nativeBrowserDefault === true && savedNativeBrowserPicked !== true && savedNativeBrowser !== true) state.settings.nativeBrowser = true;
    if (isNew) state.settings.modelUnset = true;
    try { state.settings.orchestrationRules = orchestration.orchestrationRules(state.settings.orchestrationRules, { restore: true }); } catch { state.settings.orchestrationRules = []; }
    const harnessLoaded = S.resolveLoadedHarnessSettings(savedSettings, { isNew });
    state.settings.harness = harnessLoaded.harness;
    state.settings.harnessPicked = harnessLoaded.harnessPicked;
    state.settings.harnessEngine = harnessLoaded.harnessEngine;
    state.settings.harnessEnginePicked = harnessLoaded.harnessEnginePicked;
    if (harnessLoaded.harnessDefaultsVersion > 0) state.settings.harnessDefaultsVersion = harnessLoaded.harnessDefaultsVersion; else delete state.settings.harnessDefaultsVersion;
    if (harnessLoaded.harnessMigrationNotice) state.settings.harnessMigrationNotice = harnessLoaded.harnessMigrationNotice; else delete state.settings.harnessMigrationNotice;
    let migratedOmp = harnessLoaded.ompMigrated === true;
    for (const task of state.tasks ?? []) engines.migrateHarnessRow(task);
    for (const bot of state.bots) {
      engines.migrateHarnessRow(bot);
      if (bot?.harness === "omp") { bot.harness = harness.DEFAULT_HARNESS; if (typeof bot.harnessPicked === "boolean") bot.harnessPicked = false; migratedOmp = true; }
      if (bot?.model?.harness === "omp") { bot.model = { ...bot.model, harness: harness.DEFAULT_HARNESS }; migratedOmp = true; }
    }
    for (const chat of state.chats) {
      engines.migrateHarnessRow(chat);
      for (const schedule of chat.schedules ?? []) engines.migrateHarnessRow(schedule);
      if (chat?.harness === "omp") { chat.harness = harness.DEFAULT_HARNESS; if (typeof chat.harnessPicked === "boolean") chat.harnessPicked = false; migratedOmp = true; }
      if (chat?.model?.harness === "omp") { chat.model = { ...chat.model, harness: harness.DEFAULT_HARNESS }; migratedOmp = true; }
    }
    if (migratedOmp) { state.settings.ompMigrated = true; delete state.settings.harnessMigrationNotice; } else delete state.settings.ompMigrated;
    let pending = false;
    const migrationState = S.harnessDefaultsMigrationState(state.settings);
    if (migrationState === "stamp") state.settings.harnessDefaultsVersion = S.HARNESS_DEFAULTS_VERSION;
    else if (migrationState === "migrate") {
      if (canDownload) { S.applyHarnessDefaultsMigration(state.settings); if (state.settings.ompMigrated) delete state.settings.harnessMigrationNotice; }
      else if (mainEngine) pending = true;
    }
    const attempt = (key, make, fallback) => { try { state.settings[key] = make(state.settings[key]); } catch { state.settings[key] = fallback(); } };
    attempt("background", startup.backgroundField, () => startup.backgroundField());
    attempt("quickChat", quick.quickChatField, quick.defaultQuickChat);
    attempt("holdDictate", hold.holdDictateField, hold.defaultHoldDictate);
    state.settings.macTools = mactools.macToolsField(state.settings.macTools);
    attempt("backgroundSync", sync.backgroundSyncField, sync.defaultBackgroundSync);
    attempt("sourceRecordTypes", S.sourceRecordTypesField, S.defaultSourceRecordTypes);
    attempt("sidebar", S.sidebarField, () => S.sidebarField());
    attempt("chatDisplay", (value) => settingsSync.chatDisplayField(settingsSync.chosenChatDisplay(value)), () => settingsSync.chatDisplayField());
    attempt("carouselOrder", settingsSync.carouselOrderField, () => []);
    attempt("chatChipOrder", settingsSync.chatChipOrderField, () => []);
    attempt("taskFilters", taskFactory.taskFiltersField, () => []);
    attempt("usageViews", settingsSync.usageViewsField, () => []);
    attempt("workspacePrune", prune.workspacePruneField, () => prune.workspacePruneField());
    attempt("timezones", timeLocation.timezonesField, () => ({ ...timeLocation.DEFAULT_TIMEZONES }));
    attempt("toolCallTimeoutMinutes", S.toolCallTimeoutField, () => S.TOOL_CALL_TIMEOUT_DEFAULT);
    attempt("compactOnResumeMinutes", S.compactOnResumeField, () => S.COMPACT_ON_RESUME_DEFAULT);
    try { const comp = S.resolveCompactionPercents(state.settings); state.settings.autoCompactPercent = comp.autoCompactPercent; state.settings.compactKeepPercent = comp.compactKeepPercent; }
    catch { state.settings.autoCompactPercent = S.AUTO_COMPACT_PERCENT_DEFAULT; state.settings.compactKeepPercent = S.COMPACT_KEEP_PERCENT_DEFAULT; }
    state.settings.toolLoading = S.toolLoadingField(state.settings.toolLoading);
    if (Object.hasOwn(state.settings, "modelToolLoading")) delete state.settings.modelToolLoading;
    for (const settings of [state.settings, ...state.bots.map((bot) => bot.learning)]) { if (!settings) continue; delete settings.upkeepLimit; delete settings.upkeepCapUsd; }
    agents.migrateAgents(state);
    const held = new Set(state.chats.map((chat) => chat.id));
    mainChat.migrateMainChats(state.bots, state.chats);
    // The Main chats it makes have an id of their own each time.
    state.chats = state.chats.map((chat) => (held.has(chat.id) ? chat : { ...chat, id: "new", createdAt: 0 }));
    looks.migrateLooks(state, saved_looks);
    state.settings.providers = S.providersField(state.settings.providers);
    return { state: { settings: state.settings, bots: state.bots, chats: state.chats, tasks: state.tasks, sections: state.sections }, loadedInUse, pending };
  };
  let saved_looks = {};
  const bot = (id, extra = {}) => ({ id, name: "Bot " + id, role: "Helper", instructions: "Help.", ...extra });
  const chat = (id, botId, extra = {}) => ({ id, botId, title: "Chat " + id, time: 1, messages: [], ...extra });
  const worlds = {
    "a new workspace": [{}, { isNew: true }],
    "a new workspace on a terminal host": [{}, { isNew: true, nativeBrowserDefault: true }],
    "a new workspace where the harness can't be downloaded": [{}, { isNew: true, canDownload: false, mainEngine: true }],
    "nothing saved but a bot": [{ bots: [bot("a")], chats: [chat("c1", "a", { main: true })] }, {}],
    "settings with only the welcome done": [{ settings: { onboarded: true }, bots: [bot("a"), bot("b")] }, {}],
    "an old workspace on the earlier harness": [{ settings: { harness: "pi", onboarded: true, harnessEngine: "legacy" }, bots: [bot("a")] }, {}],
    "an old workspace on the earlier harness, not downloadable": [{ settings: { harness: "pi", onboarded: true }, bots: [bot("a")] }, { canDownload: false, mainEngine: true }],
    "an old workspace on the earlier harness, not downloadable and no engine": [{ settings: { harness: "pi", onboarded: true }, bots: [bot("a")] }, { canDownload: false, mainEngine: false }],
    "a harness picked by the person": [{ settings: { harness: "pi", harnessPicked: true }, bots: [bot("a")] }, {}],
    "already migrated": [{ settings: { harness: "botkins", harnessEngine: "botkins", harnessDefaultsVersion: 1 }, bots: [bot("a")] }, {}],
    "migrated with a notice": [{ settings: { harness: "botkins", harnessEngine: "botkins", harnessDefaultsVersion: 1, harnessMigrationNotice: { version: 1, fromHarness: "pi", toHarness: "botkins", at: 5 } }, bots: [bot("a")] }, {}],
    "the retired omp harness": [{ settings: { harness: "omp" }, bots: [bot("a", { harness: "omp", harnessPicked: true, model: { model: "m", harness: "omp" } }), bot("b")], chats: [chat("c1", "a", { harness: "omp", harnessPicked: false, model: { harness: "omp" }, schedules: [{ id: 1, harnessEngine: "standard" }] })] }, {}],
    "engine names from older versions": [{ settings: { harnessEngine: "next" }, bots: [bot("a", { harnessEngine: "standard", model: { model: "m", harnessEngine: "next" } })], chats: [chat("c1", "a", { harnessEngine: "next" })], tasks: [{ id: "t1", harnessEngine: "standard" }] }, {}],
    "an appearance from before themes": [{ settings: { appearance: { theme: "dark", lightBackground: "paper", darkBackground: "forest" }, onboarded: true }, bots: [bot("a")] }, {}],
    "an appearance with a botkins theme and font": [{ settings: { appearance: { colorTheme: "botkins", font: "botkins" } }, bots: [bot("a")] }, {}],
    "a damaged appearance": [{ settings: { appearance: { theme: "nope", contrast: 500, bubble: "red" } }, bots: [bot("a")] }, {}],
    "damaged settings": [{ settings: { background: "x", quickChat: { shortcut: "bad" }, holdDictate: 5, backgroundSync: 3, sourceRecordTypes: 4, sidebar: 7, chatDisplay: "x", carouselOrder: 9, chatChipOrder: "x", taskFilters: 1, usageViews: 2, workspacePrune: "x", timezones: "x", toolCallTimeoutMinutes: "x", compactOnResumeMinutes: -3, autoCompactPercent: "x", toolLoading: "x", macTools: 4, providers: 5 }, bots: [bot("a")] }, {}],
    "settings from an earlier version": [{ settings: { sidebar: { order: ["Home", "Chats"], collapsed: true }, toolLoading: "always", modelToolLoading: { m: "always" }, upkeepLimit: 5, upkeepCapUsd: 2, providers: { anthropic: { enabled: false }, "bad id!": { enabled: true }, x: { enabled: "yes" }, "7": { enabled: true } }, autoCompactPercent: 40, compactKeepPercent: 35 }, bots: [bot("a", { learning: { upkeepLimit: 3, upkeepCapUsd: 1, other: 1 } })] }, {}],
    "orchestration rules saved": [{ settings: { orchestrationRules: [{ id: "r1", preferredModel: "a/b", by: { kind: "bot", id: "x", name: "N" }, updatedAt: 9 }] }, bots: [bot("a")] }, {}],
    "a chat display with the old default position": [{ settings: { chatDisplay: { steps: "open", completionPosition: "latest" } }, bots: [bot("a")] }, {}],
    "a chat display whose position was picked": [{ settings: { chatDisplay: { completionPosition: "latest", completionPicked: true } }, bots: [bot("a")] }, {}],
    "an earlier thinking style": [{ settings: { appearance: { thinkingStyle: "orbit" } }, bots: [bot("a")] }, {}],
    "orchestration rules damaged": [{ settings: { orchestrationRules: "x" }, bots: [bot("a")] }, {}],
    "native browser": [{ settings: { nativeBrowser: false }, bots: [bot("a")] }, { nativeBrowserDefault: true }],
    "native browser picked": [{ settings: { nativeBrowser: false, nativeBrowserPicked: true }, bots: [bot("a")] }, { nativeBrowserDefault: true }],
    "native browser already on": [{ settings: { nativeBrowser: true }, bots: [bot("a")] }, { nativeBrowserDefault: true }],
    "sections and looks": [{ sections: [{ id: "s1", name: "Work" }], bots: [bot("a", { hidden: true, sectionId: "gone" }), bot("b", { sectionId: "s1", hidden: true }), bot("c", { look: { head: "pip", palette: "fig" } }), bot("d", { look: { head: "bad" } })] }, {}],
    "sections missing": [{ bots: [bot("a", { sectionId: "x" })] }, {}],
    "a look a phone saved": [{ bots: [bot("a"), bot("b")] }, { savedLooks: { a: { head: "luna", palette: "honey", eyes: "wink" } } }],
    "many bots": [{ bots: Array.from({ length: 25 }, (_, i) => bot("bot-" + i)) }, {}],
    "a used workspace": [{ settings: { onboarded: true, approval: "all", foldTools: false, notifications: { replies: false, routines: true, requests: true, quietHours: { enabled: true, from: "22:00", to: "07:00" } } }, bots: [bot("a")], chats: [chat("c1", "a")] }, {}],
  };
  for (const [label, [input, opts]] of Object.entries(worlds)) {
    saved_looks = opts.savedLooks ?? {};
    const out = openState(input, opts);
    // The settings are written as what differs from the defaults.
    const base = prefs.defaultSettings;
    const set = {}; const gone = [];
    for (const k of new Set([...Object.keys(base), ...Object.keys(out.state.settings)])) { if (!(k in out.state.settings)) gone.push(k); else if (JSON.stringify(out.state.settings[k]) !== JSON.stringify(base[k])) set[k] = out.state.settings[k]; }
    (files.boot ??= []).push({ fn: "openSettings", label, input: clone(input), opts: clone(opts), ok: clone({ ...out, state: { ...out.state, settings: { set, gone } } }) });
  }
  void record;
}

// ── starters and the app's own templates ────────────────────────────────────────────────────────
{
  // The words are data, so the Rust crate reads them from files the JavaScript wrote.
  writeFileSync(join(here, "../src/data/starters.json"), JSON.stringify({ discretion: starters.DISCRETION, starters: starters.STARTERS }, null, 1) + "\n");
  writeFileSync(join(here, "../src/data/first_party.json"), JSON.stringify({ marketplace: firstParty.FIRST_PARTY_MARKETPLACE, newerHeads: firstParty.NEWER_HEADS, starterHeads: firstParty.STARTER_HEADS, homeStarters: firstParty.HOME_STARTERS, templates: firstParty.FIRST_PARTY_TEMPLATES }, null, 1) + "\n");
  const { each } = recorder("starters");
  each("starterById", starters.starterById, [...starters.STARTERS.map((s) => [s.id]), ["nope"], [undefined], [null], [5], [["chief-of-staff"]], ["constructor"].map((v) => [v])]);
  each("everyday", () => starters.EVERYDAY_STARTERS.map((s) => s.id), [[]]);
  // The lists themselves are in src/data. What is kept here is a digest of each, as JSON.stringify writes it.
  const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  each("digest", (name) => ({ starters: digest(starters.STARTERS), homeStarters: digest(firstParty.HOME_STARTERS), bundledTemplates: digest(firstParty.bundledTemplates()), firstParty: digest(firstParty.FIRST_PARTY_TEMPLATES) })[name], [["starters"], ["homeStarters"], ["bundledTemplates"], ["firstParty"]]);
  each("contractOf", firstParty.contractOf, firstParty.bundledTemplates().filter((_, i) => i % 5 === 0).map((entry) => [entry]));
  each("heads", () => ({ newer: firstParty.NEWER_HEADS, starter: firstParty.STARTER_HEADS, marketplace: firstParty.FIRST_PARTY_MARKETPLACE }), [[]]);
}

// ── a bot as a portable file ────────────────────────────────────────────────────────────────────
{
  process.env.HOME = "/home/tester";
  const exp = await load("bot-export.mjs");
  const { each, record } = recorder("export");
  each("agentSlug", exp.agentSlug, [["Scout"], ["  Mixed CASE & symbols!! "], ["Crème brûlée"], ["日本語"], [""], [null], [undefined], [5], ["a".repeat(80)], ["--x--"], ["Ａｂｃ"], ["ﬁne print"], ["a b\tc"]]);
  const dirty = [
    "plain text", "see /Users/sam/notes.txt now", "https://example.com/home/page", "at ~/Documents/x and /home/sam", "C:\\Users\\Sam\\file.txt", "C:\\ProgramData\\x", "/opt/tool and /optional/x", "/home", "/home/", "x/home/y", "(/Users/sam/f)",
    "/var/lib/db, /private/var/x; /mnt/disk: /Volumes/Data", "/srv/app\n/root/.ssh", "~/", "a~/b", "-/Users/x", "word/Users/x", "ok /Users", "/Users\"quoted\"",
    "sk-abcdefghijklmnopqrstuv", "sk-proj-abcdefghijklmnopqrstuv1234", "rk-live-abcdefghijklmnop", "ghp_abcdefghijklmnopqrstuvwx", "github_pat_abcdefghijklmnopqrstuvwxyz", "xoxb-1234567890-abc", "AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLEQ",
    "AIzaabcdefghijklmnopqrstuvwxyz0123456789", "glpat-abcdefghijklmnop", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz", "Basic abcdefghijklmnopqrstuvwxyz==", "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4fw",
    "-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----", "-----BEGIN PRIVATE KEY-----\nabc", "task-abcdefghijklmnopqrstuvwx", "ask-abcdefghijklmnopqrstuv",
    "home /Users/sam and key sk-abcdefghijklmnopqrstuv", "My address is 1600 Amphitheatre Parkway, Mountain View, CA 94043", "latitude 37.4220, longitude -122.0841", "Living at 12 Rue de la Paix\nSecond line",
    "/opt/x/ y", "/opt/x\u00a0y", "/opt/x\u2003y", "/opt/x\ufeffy", "/Users/sam/é/ü",
  ];
  each("scrubValue", (value, roots) => { const notes = []; const out = exp.scrubValue(value, { roots, notes }); return { out, notes }; }, [
    ...dirty.map((text) => [text, []]),
    ["see /work/space/x and /work/spacey", ["/work/space"]], ["/ab/c", ["/ab"]], ["/abc/d", ["/abc", ""]],
    [{ a: "/Users/x", b: ["sk-abcdefghijklmnopqrstuv", { c: "/opt/y" }], d: 5, e: null, f: true }, []], [["/home/x", "ok"], []], [5, []], [null, []], [{}, []], [[], []],
    [{ "": "/Users/x", k: { "": "/opt/z" } }, []],
  ]);
  const tmpl = (extra = {}) => JSON.stringify({ format: "botkins.bot-template", version: 1, name: "Scout", role: "Finds sources", instructions: "Find things.", ...extra });
  const agentText = (extra = {}, agent = undefined) => JSON.stringify({ format: exp.AGENT_FORMAT, version: 1, exportedAt: "2026-01-01T00:00:00.000Z", template: JSON.parse(tmpl()), ...(agent && { agent }), ...extra });
  const skill = { name: "pdf", description: "Reads PDFs.", instructions: "Use it." };
  const routine = { name: "Morning", instructions: "Summarize.", cadence: { kind: "daily", time: "08:00" } };
  const agentCases = [
    undefined, null, "", " ", "x", "{", "[]", "null", "5", tmpl(), tmpl({ name: "" }), agentText(), agentText({}, {}), agentText({ extra: 1 }), agentText({ version: 0 }), agentText({ version: 2 }), agentText({ version: 1.5 }), agentText({ version: "1" }), agentText({ template: [] }), agentText({ template: null }),
    agentText({}, { model: { model: "m", provider: "p", source: "s", reasoningEffort: "high" } }), agentText({}, { model: { model: "m", extra: 1 } }), agentText({}, { model: { provider: "p" } }), agentText({}, { model: { model: "" } }), agentText({}, { model: { model: 5 } }), agentText({}, { model: [] }),
    agentText({}, { fastMode: "fast" }), agentText({}, { fastMode: "slow" }), agentText({}, { harness: "botkins" }), agentText({}, { harness: " " }), agentText({}, { harness: "x".repeat(41) }), agentText({}, { face: "coding" }), agentText({}, { face: "sleepy" }),
    agentText({}, { voice: { tts: { provider: "openai", voice: "alloy" } } }), agentText({}, { voice: null }), agentText({}, { voice: { nope: 1 } }), agentText({}, { bubbleColor: "#ABCDEF" }), agentText({}, { bubbleColor: "red" }), agentText({}, { bubbleColor: null }),
    agentText({}, { teamwork: false }), agentText({}, { teamwork: "no" }), agentText({}, { profile: { "AGENTS.md": "x", "USER.md": "me" }, userProfileDescribesOwner: true }), agentText({}, { profile: { "NOPE.md": "x" } }), agentText({}, { profile: { "AGENTS.md": 5 } }), agentText({}, { userProfileDescribesOwner: "yes" }),
    agentText({}, { tools: { families: { browser: "off" }, tools: { a: "always", b: "deferred" }, skillsOff: ["pdf", "pdf", " x "] } }), agentText({}, { tools: { families: { browser: "maybe" } } }), agentText({}, { tools: { nope: 1 } }), agentText({}, { tools: { families: [] } }), agentText({}, { tools: { skillsOff: [""] } }), agentText({}, { tools: { skillsOff: "x" } }), agentText({}, { tools: {} }),
    agentText({}, { catalogSkills: [{ catalog: "c", name: "n", version: "1" }, { name: "m" }] }), agentText({}, { catalogSkills: [{ catalog: "c" }] }), agentText({}, { catalogSkills: [{ name: 5 }] }), agentText({}, { catalogSkills: {} }), agentText({}, { catalogSkills: [{ name: "n", extra: 1 }] }), agentText({}, { catalogSkills: [5] }),
    agentText({}, { mcpServers: ["A", " B ", "A"] }), agentText({}, { mcpServers: [1] }), agentText({}, { mcpServers: "x" }), agentText({}, { mcpExposure: { A: "deferred" } }), agentText({}, { mcpExposure: [] }), agentText({}, { projects: { all: true } }), agentText({}, { projects: { all: false } }), agentText({}, { projects: { names: ["Atlas", "Atlas"] } }), agentText({}, { projects: { names: "x" } }), agentText({}, { projects: { nope: 1 } }), agentText({}, { projects: {} }),
    agentText({}, { memory: "- a\n" }), agentText({}, { memory: 5 }), agentText({}, { memory: "x".repeat(24001) }), agentText({}, { routines: [routine] }), agentText({}, { routines: [{ ...routine, timezone: "Europe/Paris", deliver: { to: "goal", category: "health" }, notify: false, script: "echo hi", followUp: true, model: { model: "m" } }] }),
    agentText({}, { routines: [{ ...routine, deliver: { to: "chat", category: "health" } }] }), agentText({}, { routines: [{ ...routine, deliver: { to: "nowhere" } }] }), agentText({}, { routines: [{ ...routine, notify: true }] }), agentText({}, { routines: [{ ...routine, followUp: "x" }] }), agentText({}, { routines: [{ ...routine, instructions: "" }] }), agentText({}, { routines: [{ ...routine, instructions: "x".repeat(4001) }] }),
    agentText({}, { routines: [{ ...routine, name: "" }] }), agentText({}, { routines: [{ ...routine, cadence: { kind: "nope" } }] }), agentText({}, { routines: [{ ...routine, timezone: "Not/AZone" }] }), agentText({}, { routines: [{ ...routine, extra: 1 }] }), agentText({}, { routines: [5] }), agentText({}, { routines: "x" }), agentText({}, { routines: [{ name: "S", cadence: { kind: "daily", time: "08:00" }, script: "echo hi" }] }),
    agentText({}, { nope: 1 }), agentText({}, []), JSON.stringify({ format: exp.AGENT_FORMAT, version: 1, template: { ...JSON.parse(tmpl()), version: 2, bundle: { skills: [skill], routines: [{ name: "r", instructions: "i", cadence: { kind: "daily", time: "08:00" } }] } } }),
    JSON.stringify({ format: exp.AGENT_FORMAT, version: 1, template: { ...JSON.parse(tmpl()), version: 2, bundle: { skills: [skill] } }, agent: {} }), "x".repeat(2 * 1024 * 1024 + 1),
  ];
  each("parseAgentFile", exp.parseAgentFile, agentCases.map((text) => [text]));
  const names = (list) => ({ bots: list.map((name, i) => ({ id: "b" + i, name })), settings: { harness: "botkins" }, mcpServers: [{ id: "m1", name: "Research" }, { id: "m2", name: "Mail" }], projects: [{ id: "p1", name: "Atlas" }] });
  const ws = (state) => ({ state });
  each("freeName", (state, wanted) => exp.freeName(ws(state), wanted), [
    [names([]), "Scout"], [names(["Scout"]), "Scout"], [names(["scout", "Scout 2"]), " Scout "], [names(["Scout", "Scout 2", "Scout 3"]), "Scout"], [names(["x".repeat(48)]), "x".repeat(60)], [names(["x".repeat(48), "x".repeat(46) + " 2"]), "x".repeat(60)],
    [names(["Ab "]), "Ab "], [names(["Name"]), "Name \u00a0"],
  ]);
  const preview = (state, text, name) => exp.previewAgent(ws(state), text, name === undefined ? {} : { name });
  const previews = [
    [names(["Scout"]), tmpl(), undefined], [names([]), tmpl(), "Custom"], [names([]), tmpl(), 5], [names([]), tmpl(), ""], [names([]), tmpl(), null], [names(["Scout"]), tmpl(), "x".repeat(49)],
    [names([]), agentText({}, { mcpServers: ["research", "Unknown"], projects: { names: ["atlas", "Gone"] }, catalogSkills: [{ catalog: "c", name: "n", version: "1" }, { name: "m", version: "2" }, { name: "o", catalog: "k" }], harness: "pi", routines: [routine, { ...routine, name: "S", script: "echo" }] }), undefined],
    [names([]), agentText({}, { harness: "botkins" }), undefined], [{ ...names([]), settings: {} }, agentText({}, { harness: "pi" }), undefined], [names([]), "x", undefined],
  ];
  each("previewAgent", preview, previews);
  each("previewView", (state, text, name) => exp.previewView(preview(state, text, name)), previews.filter((_, i) => ![2, 3, 5, 9].includes(i)));
  // A bot with everything, exported as the rich bot of test/bot-export.test.mjs is.
  const secret = "hunter2-secret-value";
  const rich = (extra = {}) => ({
    now: NOW, vault: [{ label: "Research API", secret }], memory: { scout: "- Sam likes short answers.\n" },
    settings: { harness: "botkins" }, mcpServers: [{ id: "srv-research", name: "Research" }, { id: "srv-mail", name: "Mail", enabled: false }, { id: "srv-off", name: "Off" }, { id: "srv-noname" }], projects: [{ id: "p1", name: "Atlas" }, { id: "p2", name: "Other" }],
    bots: [{ id: "scout", name: "Scout Ünï", role: "Finds sources", summary: "Finds sources", instructions: "Find things in /Users/sam/work. Key sk-abcdefghijklmnopqrstuv.", look: { head: "pip", palette: "fig" }, face: "coding", voice: { tts: { provider: "openai" } }, bubbleColor: "#aabbcc", teamwork: false, fastMode: "fast", model: { model: "gpt-test", provider: "copilot", reasoningEffort: "high", extra: 1 }, skillsOff: ["pdf"], catalogSkills: [{ catalog: "demo", name: "summarize", version: "1.2.0", extra: 1 }], mcpOff: ["srv-off"], mcpExposure: { "srv-research": "deferred", "srv-mail": "off", gone: "x" }, access: { projects: ["p1", "gone"] }, learnedSkills: [{ name: "x" }], bundle: { skills: [{ name: "pdf", description: "Reads PDFs.", instructions: "Use it." }] }, ...extra }],
    chats: [
      { id: "c1", botId: "scout", title: "t", time: 1, schedules: [
        { id: 1, routine: true, name: "morning brief", prompt: "Summarize the news.", cadence: { kind: "daily", time: "08:00" }, timezone: "Europe/Paris", deliver: { to: "feed" } },
        { id: 2, routine: true, name: "Disk check", prompt: "Check /opt/data.", cadence: { kind: "daily", time: "09:00" }, script: "df -h /opt/data", followUp: true, deliver: { to: "routine" }, notify: false },
        { id: 3, routine: true, name: "Zeta", prompt: "z", cadence: { kind: "daily", time: "10:00" }, deliver: { to: "goal", category: "health" } },
        { id: 4, routine: true, name: "alpha", prompt: "a", cadence: { kind: "daily", time: "10:00" }, proactive: true },
        { id: 5, name: "not a routine", prompt: "n" }, { id: 6, routine: true, name: "Private", prompt: "p", cadence: { kind: "daily", time: "11:00" }, script: "x", scriptInput: { credentialId: "k" } },
        { id: 7, routine: true, name: "Alpha", prompt: "second", cadence: { kind: "daily", time: "12:00" } }, { id: 8, routine: true, name: "beta-2", cadence: { kind: "daily", time: "12:00" } }, { id: 9, routine: true, name: "Beta 1", prompt: "x", cadence: { kind: "daily", time: "12:00" } }, { id: 10, routine: true, name: "_under", prompt: "x", cadence: { kind: "daily", time: "12:00" } }, { id: 11, routine: true, name: "9 lives", prompt: "x", cadence: { kind: "daily", time: "12:00" } },
      ], model: { model: "routine-model", provider: "p", extra: 1 }, fromTemplate: true },
      { id: "c2", botId: "scout", createdBy: "member", title: "m", time: 1, schedules: [{ id: 1, routine: true, name: "Member routine", prompt: "x", cadence: { kind: "daily", time: "08:00" } }] },
    ],
    profile: {},
  });
  const exportCall = (state, botId, options) => {
    const copy = state;
    const secrets = copy.vault ?? [];
    const fake = {
      state: copy, dir: "/nonexistent-botkins-dir",
      bot: (id) => { const bot = copy.bots.find((b) => b.id === id); if (!bot) throw new Error("Unknown bot"); return bot; },
      bundleForBot: (bot, person = "owner") => bundle.currentBotBundle(bot, copy.chats, person),
      getBotToolPolicy: () => ({ families: { browser: "off", files: "deferred" }, tools: { wiki_read: "always" } }),
      memory: { read: (id) => copy.memory?.[id] ?? "" },
      vault: { locked: false, list: () => secrets.map((entry, id) => ({ id, label: entry.label })), ref: (id) => id, get: (id) => secrets[id].secret },
    };
    return exp.exportAgent(fake, botId, options);
  };
  const full = { memory: true, routines: true, scripts: true, now: NOW };
  const exportCases = [
    [rich(), "scout", { now: NOW }], [rich(), "scout", full], [rich(), "scout", { routines: true, now: NOW }], [rich(), "scout", { memory: true, now: NOW }], [rich(), "scout", { userProfile: false, now: NOW }], [rich(), "scout", { format: "json", now: NOW }], [rich(), "scout", { format: "yaml", now: NOW }],
    [rich(), "scout", { scripts: true, now: NOW }], [rich(), "nope", { now: NOW }], [rich({ instructions: "The key is hunter2-secret-value." }), "scout", { now: NOW }], [{ ...rich(), memory: { scout: "- the key is hunter2-secret-value\n" } }, "scout", { memory: true, now: NOW }], [{ ...rich(), memory: { scout: "- the key is hunter2-secret-value\n" } }, "scout", { now: NOW }],
    [{ ...rich(), vault: [{ label: "Short", secret: "abc" }] }, "scout", { now: NOW }], [rich({ access: { all: true }, summary: undefined, look: undefined, face: "weird", fastMode: "x", teamwork: true, voice: undefined, bubbleColor: undefined, model: undefined, skillsOff: [], catalogSkills: [], learnedSkills: [], bundle: undefined }), "scout", { now: NOW }],
    [{ ...rich(), settings: {}, mcpServers: undefined, projects: undefined }, "scout", { now: NOW }], [rich({ name: "日本語", instructions: "Contact: latitude 37.4220, longitude -122.0841\nHello" }), "scout", { now: NOW }],
    [rich({ bundle: { skills: [{ name: "pdf", description: "Reads PDFs.", instructions: "Use it from ~/Documents." }], routines: [{ name: "r", instructions: "i", cadence: { kind: "daily", time: "08:00" } }] } }), "scout", { format: "json", now: NOW }],
  ];
  each("exportAgent", exportCall, exportCases.map(([state, id, options]) => [state, id, options]));
  void record;
}

// ── bots, sections and chat flags ───────────────────────────────────────────────────────────────
{
  const { Workspace: W } = await load("workspace.mjs");
  const { Agents } = agents;
  const bot = (id, extra = {}) => ({ id, name: "Bot " + id, role: "Helper", instructions: "Help.", look: { head: "pip", palette: "fig" }, ...extra });
  const chat = (id, botId, extra = {}) => ({ id, botId, title: "Chat " + id, time: 1, messages: [], ...extra });
  const world = (input, extra = {}) => {
    const state = clone(input);
    state.bots ??= []; state.chats ??= []; state.runs ??= []; state.panels ??= []; state.sections ??= [];
    const sessions = [];
    const ws = {
      state, dir: "/nonexistent-botkins-dir", extra,
      active: { has: (id) => (extra.active ?? []).includes(id), get: () => undefined },
      isCompacting: (id) => (extra.compacting ?? []).includes(id),
      save() {}, notify() {}, clearCatalogs() {},
      bot: (id) => W.prototype.bot.call(ws, id), chat: (id) => W.prototype.chat.call(ws, id),
      integrations: { initializeBots() {}, removeBotSkills() {}, removeBotCatalogSkills() {}, learnedSkillDirectory: () => "/nonexistent-botkins-dir/learned", botCatalogDirectory: () => "/nonexistent-botkins-dir/catalog" },
      plugins: { forgetBot() {} },
      // As desktop/spaces.mjs touches a space.
      spaces: { touch(spaceId, now = Date.now()) { const space = (state.spaces ?? []).find((item) => item.id === spaceId); if (!space) return; space.updatedAt = now; space.rev = (space.rev ?? 0) + 1; } },
      providers: {
        default: { id: "botkins" },
        get: (provider) => ({ deleteSession: async (id) => { sessions.push([id, provider]); } }),
        agents: async () => clone(extra.agents ?? []),
      },
    };
    ws.agents = new Agents(ws);
    return { ws, sessions };
  };
  const shape = (ws) => {
    const out = { bots: ws.state.bots, chats: ws.state.chats.map((c) => { const { messages: _m, ...rest } = c; return rest; }), runs: ws.state.runs, panels: ws.state.panels, sections: ws.state.sections };
    for (const key of ["newBotOff", "spaces"]) if (ws.state[key] !== undefined) out[key] = ws.state[key];
    return clone(out);
  };
  const flat = (input) => ({ ...input, chats: input.chats?.map(({ messages: _m, ...rest }) => rest) });
  const cases = (files.bots ??= []);
  const run = async (fn, input, args, extra = {}, normalize = (x) => x) => {
    const { ws, sessions } = world(input, extra);
    const copy = encode(args);
    const before = shape(ws);
    // Only the parts of the state an operation changed are written.
    const changed = (state) => Object.fromEntries(Object.entries(state).filter(([key, held]) => JSON.stringify(held) !== JSON.stringify(before[key])));
    let out;
    try {
      const result = await ws.agents[fn](...decode(copy));
      const done = normalize({ result: result === undefined ? null : clone(result), state: shape(ws), sessions });
      out = { ok: { ...done, state: changed(done.state) } };
    } catch (error) {
      out = { error: String(error.message), state: changed(shape(ws)) };
    }
    const flatInput = flat(clone(input));
    cases.push({ fn, input: nameOf(flatInput) ?? flatInput, extra, args: copy, ...out });
  };
  const base = {
    bots: [bot("a"), bot("b", { pinned: true, sectionId: "s1" }), bot("c", { hidden: true, sectionId: "s2" })],
    sections: [{ id: "s1", name: "Work" }, { id: "s2", name: "Home" }, { id: "s3", name: "Spare" }],
    chats: [chat("ca", "a", { main: true }), chat("cb", "b"), chat("cc", "c", { unread: true }), chat("cr", "a", { unread: true, schedules: [{ id: 1, routine: true, name: "R" }] })],
  };
  named.botsBase = flat(base);
  for (const [id, patch] of [["a", { pinned: true }], ["a", { hidden: true }], ["b", { hidden: true }], ["b", { sectionId: null }], ["b", { sectionId: "s2" }], ["b", { sectionId: "nope" }], ["b", { sectionId: 5 }], ["a", { teamwork: false }], ["a", { teamwork: "no" }], ["a", { pinned: 1 }], ["a", { other: true }], ["a", {}], ["a", null], ["a", undefined], ["nope", { pinned: true }], [5, {}],
    ["a", { pinned: true, hidden: "x" }], ["a", { pinned: true, other: 1 }], ["a", { sectionId: "s1", hidden: true }], ["a", []], ["a", "ab"], ["a", ["x"]]]) await run("setBotFlags", base, [id, patch]);
  for (const id of ["a", "b", "c", "nope", 5, undefined]) await run("makePrimary", base, [id]);
  for (const ids of [["a", "b", "c"], ["c", "a", "b"], ["b", "c", "a"], ["c", "b"], ["a", "a", "b"], ["a", "b", "c", "d"], ["a", "b", "x"], "abc", null, undefined, [], [1, 2, 3], ["a", "b", 5]]) await run("reorderBots", base, [ids]);
  const newId = ({ result, state, sessions }) => {
    const last = state.sections[state.sections.length - 1];
    return { result: "new", state: { ...state, sections: state.sections.map((section) => (section === last ? { ...section, id: "new" } : section)) }, sessions };
  };
  for (const name of ["Errands", "  Trim  ", "", "   ", "x".repeat(40), "x".repeat(41), 5, null, undefined, ["a"], "Ünï"]) await run("addSection", base, [name], {}, newId);
  for (const [id, name] of [["s1", "Renamed"], ["s1", ""], ["s1", "x".repeat(41)], ["nope", "x"], [5, "x"], ["s1", 5], [undefined, "x"]]) await run("renameSection", base, [id, name]);
  for (const ids of [["s3", "s1"], ["s2"], [], ["s1", "s1", "s3"], ["nope"], ["s1", "nope"], null, "s1", undefined, [5], ["s3", "s2", "s1"]]) await run("orderSections", base, [ids]);
  for (const id of ["s1", "s2", "s3", "nope", 5, undefined]) await run("deleteSection", base, [id]);
  for (const [id, patch, extra] of [["cb", { pinned: true }, {}], ["cb", { archived: true }, {}], ["cb", { archived: false }, {}], ["cb", { unread: true }, {}], ["cc", { unread: false }, {}], ["cr", { unread: true }, {}], ["cr", { unread: false, pinned: true }, {}], ["ca", { archived: true }, {}], ["ca", { archived: true }, { active: ["ca"] }], ["ca", { archived: true }, { compacting: ["ca"] }], ["ca", { archived: false }, {}], ["ca", { pinned: true, archived: true }, {}],
    ["cb", { pinned: "yes" }, {}], ["cb", { other: true }, {}], ["cb", { pinned: true, other: true }, {}], ["cb", {}, {}], ["cb", null, {}], ["nope", {}, {}], [5, {}, {}], ["cb", { pinned: 1, other: 1 }, {}], ["cb", { other: 1, pinned: 1 }, {}]]) await run("setChatFlags", base, [id, patch], extra);
  const marked = { ...base, chats: [...base.chats, chat("cd", "a", { unread: false }), chat("ce", "b", { unread: true })] };
  // A routine's chat that is unread because a run of it was cut off.
  const cut = { ...base, chats: [...base.chats, chat("ct", "a", { unread: true, unreadFor: "interrupted", schedules: [{ id: 2, routine: true, name: "C" }] })] };
  for (const patch of [{ unread: false }, { unread: true }, { pinned: true }]) await run("setChatFlags", cut, ["ct", patch]);
  await run("markChatsRead", cut, [["ct", "cr"]]);
  for (const ids of [["cc"], ["cc", "ce", "cc"], ["nope"], [], ["cd"], ["cr"], [""], [5], ["x".repeat(201)], ["x".repeat(200)], ["a\u0000b"], "cc", null, undefined, ["cc", 5], ["cc", ""]]) await run("markChatsRead", marked, [ids]);
  for (const [id, title] of [["cb", "New title"], ["cb", "  Trimmed  "], ["cb", ""], ["cb", "x".repeat(121)], ["cb", "x".repeat(120)], ["cb", 5], ["cb", null], ["ca", "Rename main"], ["nope", "x"], [5, "x"], ["cb", "😀".repeat(60)], ["cb", "😀".repeat(61)]]) await run("renameChat", base, [id, title]);
  const rich = {
    bots: [bot("a"), bot("b"), bot("c"), bot("d")],
    chats: [
      chat("ca", "a", { main: true }), chat("cb1", "b", { sessionId: "sess-b1", established: true, sessionProvider: "copilot" }), chat("cb2", "b", { established: true, sessions: { botkins: { ref: "ref-b2" }, copilot: {} } }),
      chat("g1", "a", { botIds: ["a", "b", "c"], members: { a: { established: true }, b: { established: true, sessionProvider: "botkins" }, c: { sessions: { botkins: { ref: "m-c" } } } } }),
      chat("g2", "a", { botIds: ["a", "b"], members: { a: { established: true }, b: { established: true } } }), chat("pc", "b", { projectChat: true, botIds: ["b", "c"], members: { b: { sessions: { botkins: { ref: "pc-b" } } } } }),
      chat("cd", "d", { helpers: { b: { established: true, sessionProvider: "copilot" } }, savedForks: { f1: { sessionId: "fork-d", established: true, helpers: { b: { established: true } } } } }),
      chat("cb3", "b", { helpers: { b: { established: true } }, routes: undefined }), chat("cb4", "b", { savedForks: { f2: { helpers: { b: { established: true, sessionId: "hb-f2" } }, established: true } }, sessionId: "cb4-own", established: true, routes: { x: { sessionId: "route-1", established: true } } }),
      chat("cc1", "c", { main: true }),
    ],
    runs: [{ id: "r1", chatId: "cb1", time: 1, status: "Done" }, { id: "r2", chatId: "ca", time: 2, status: "Done" }, { id: "r3", chatId: "g1", time: 3, status: "Done" }],
    panels: [{ id: "p1", botId: "b", spaceId: "sp1", title: "P" }, { id: "p2", botId: "a", spaceId: "sp1" }, { id: "p3", botId: "b" }],
    spaces: [{ id: "sp1", name: "S", rev: 3, updatedAt: 1 }], sections: [],
    newBotOff: { hiddenSkillsOff: [{ botId: "b", name: "x" }, { botId: "a", name: "y" }], other: 1 },
  };
  named.botsRich = flat(rich);
  Date.now = () => NOW;
  const touched = ({ result, state, sessions }) => ({ result, state: { ...state, spaces: state.spaces?.map((space) => ({ ...space, updatedAt: space.updatedAt === NOW ? "now" : space.updatedAt })) }, sessions });
  for (const [id, extra] of [["b", {}], ["a", {}], ["c", {}], ["d", {}], ["nope", {}], [5, {}], ["b", { active: ["cb1"] }], ["b", { compacting: ["cb2"] }], ["b", { active: ["g1"] }], ["a", { active: ["cb1"] }], ["b", { active: ["pc"] }]]) await run("deleteBot", rich, [id], extra, touched);
  await run("deleteBot", { bots: [bot("a")], chats: [chat("ca", "a")] }, ["a"]);
  await run("deleteBot", { bots: [bot("a"), bot("b", { bundle: { skills: [] } })], chats: [] }, ["a"]);
  await run("deleteBot", { bots: [bot("a", { hidden: true }), bot("b")], chats: [] }, ["b"]);
  await run("deleteBot", { bots: [bot("a", { hidden: true }), bot("b")], chats: [] }, ["a"]);
  const agentList = [
    { provider: "copilot", providerName: "GitHub Copilot", name: "reviewer", title: "Code reviewer", description: "Reviews code for bugs. Also more text here.", instructions: "Review.", model: { model: "gpt-x", provider: "copilot" }, modelName: "GPT X", file: "/home/x/.copilot/agents/reviewer.md", ownTools: true },
    { provider: "copilot", providerName: "GitHub Copilot", name: "plain", title: "A very long title that goes on and on and on past the forty-eight character limit", description: undefined, instructions: "Do it.", missingModel: "m".repeat(100) },
    { provider: "claude", providerName: "Claude", name: "huge", title: "Huge", description: "Has long instructions.", instructions: "x".repeat(30001), model: { model: "m" } },
    { provider: "claude", providerName: "Claude", name: "have", title: "Have", description: "Already a bot.", instructions: "i", model: { model: "m" } },
    { provider: "copilot", providerName: "GitHub Copilot", name: "nomodelname", title: "No name", description: "x".repeat(300), instructions: "I", model: { model: "mm", provider: "p" } },
  ];
  const withOrigin = { bots: [bot("a"), bot("o", { origin: { provider: "claude", agent: "have" } })], chats: [] };
  await run("importable", withOrigin, [], { agents: agentList });
  await run("importable", withOrigin, [], { agents: [] });
  const noIds = ({ result, state, sessions }) => ({ result: result.length, state: { ...state, bots: state.bots.map(({ id, look, ...rest }) => (state.bots.length && rest.origin ? { ...rest, madeNow: !["a", "o"].includes(id) } : rest)), chats: state.chats.map(({ id, botId, createdAt, ...rest }) => ({ ...rest, own: ["a", "o"].includes(botId) })) }, sessions });
  for (const [keys, person] of [[["copilot:reviewer"], undefined], [["copilot:reviewer", "copilot:plain"], undefined], [["copilot:reviewer", "copilot:reviewer"], undefined], [["claude:have"], undefined], [["claude:huge"], undefined], [["copilot:reviewer", "claude:huge"], undefined], [["copilot:nope"], undefined], [[], undefined], ["copilot:reviewer", undefined], [[5], undefined], [null, undefined], [Array.from({ length: 101 }, (_, i) => "copilot:p" + i), undefined], [["copilot:reviewer"], "member1"], [["copilot:nomodelname"], undefined]])
    await run("importAgents", withOrigin, person === undefined ? [keys] : [keys, person], { agents: agentList }, noIds);
  // What a new bot is made of (workspace.mjs addBot, up to the point where it is installed).
  const made = (input, data, person = "owner") => {
    const state = clone(input); state.bots ??= [];
    let installed;
    const ws = { state, installBot(b, bundleInput, index, opts) { installed = { bot: clone(b), bundle: clone(bundleInput), index, opts: clone(opts) }; return b.id; }, ...{} };
    // The ids come from the generator's own counter, so the same bot is made each time.
    const out = W.prototype.addBot.call(ws, clone(data), person, { starterFiles: false });
    void out;
    const { id, look, ...rest } = installed.bot;
    return { bot: rest, hasLook: !!look, bundle: installed.bundle ?? null };
  };
  const addCases = [
    [{ name: "Scout", role: "Finds", instructions: "Find." }], [{ name: " Scout ", role: " Finds ", instructions: " Find. ", face: "coding", summary: " About " }], [{ name: "", role: "Finds", instructions: "x" }], [{ name: "x".repeat(49), role: "r", instructions: "i" }], [{ name: "n", role: "x".repeat(91), instructions: "i" }], [{ name: "n", role: "r", instructions: "x".repeat(30001) }], [{ name: "n", role: "r", instructions: "x".repeat(30000) }],
    [{ name: "n", role: "r", instructions: "i", face: "weird" }], [{ name: "n", role: "r", instructions: "i", face: "searching" }], [{ name: "n", role: "r", instructions: "i", summary: "x".repeat(241) }], [{ name: "n", role: "r", instructions: "i", summary: "x".repeat(240) }], [{ name: "n", role: "r", instructions: "i", summary: 5 }], [{ name: "n", role: "r", instructions: "i", summary: "" }],
    [{ name: "n", role: "r", instructions: "i", look: { head: "pip", palette: "fig" } }], [{ name: "n", role: "r", instructions: "i", look: { head: "bad" } }], [{ name: "n", role: "r", instructions: "i", look: "x" }], [{ name: "n", role: "r", instructions: "i", look: 0 }], [{ name: "n", role: "r", instructions: "i", avatar: "silhouette" }],
    ...starters.STARTERS.map((s) => [{ name: "n", role: "r", instructions: "i", starter: s.id }]), [{ name: "n", role: "r", instructions: "i", starter: "nope" }], [{ name: "n", role: "r", instructions: "i", starter: 5 }],
    [{ name: "n", role: "r", instructions: "i", voice: { tts: { provider: "openai", voice: "alloy" } } }], [{ name: "n", role: "r", instructions: "i", voice: null }], [{ name: "n", role: "r", instructions: "i", voice: {} }], [{ name: "n", role: "r", instructions: "i", voice: { nope: 1 } }], [{ name: "n", role: "r", instructions: "i", voice: "x" }], [{ name: "n", role: "r", instructions: "i", voice: { working: "off" } }],
    [{ name: "n", role: "r", instructions: "i", bubbleColor: "#ABCDEF" }], [{ name: "n", role: "r", instructions: "i", bubbleColor: "" }], [{ name: "n", role: "r", instructions: "i", bubbleColor: null }], [{ name: "n", role: "r", instructions: "i", bubbleColor: "red" }], [{ name: "n", role: "r", instructions: "i", bubbleColor: 5 }],
    [{ name: "n", role: "r", instructions: "i", bundle: { skills: [{ name: "pdf", description: "d", instructions: "i" }] } }], [{ name: "n", role: "r", instructions: "i", bundle: "x" }], [{ name: "n", role: "r", instructions: "i" }, "member1"], [{ name: "n", role: "r", instructions: "i" }, "owner"], [null], [undefined], ["x"], [5], [[]], [{}], [{ name: 5, role: "r", instructions: "i" }],
    [{ name: "n", role: "r", instructions: "i", summary: "s", look: { head: "pip" }, voice: { working: "subtle" }, bubbleColor: "#112233", face: "coding", starter: "chief-of-staff" }, "member2"],
  ];
  for (const [data, person] of addCases) {
    const input = { bots: [bot("x", { look: { head: "pip", palette: "fig" } })] };
    let out;
    try { out = { ok: made(input, data, person) }; } catch (error) { out = { error: String(error.message) }; }
    cases.push({ fn: "addBot", input, args: encode([data, person]), ...out });
  }
  const updated = (input, id, data) => {
    const state = clone(input);
    const ws = { state, bot: (botId) => W.prototype.bot.call(ws, botId), save() {} };
    W.prototype.updateBot.call(ws, id, clone(data));
    return clone(state.bots);
  };
  const updInput = { bots: [bot("a", { voice: { working: "off" }, bubbleColor: "#112233", summary: "s", clarificationInstructions: "q" }), bot("b")] };
  for (const [id, data] of [["a", { name: "New" }], ["a", { name: "" }], ["a", { name: "x".repeat(49) }], ["a", { role: "R2", instructions: "I2" }], ["a", { role: "x".repeat(91) }], ["a", { instructions: "x".repeat(30001) }], ["a", { summary: " About " }], ["a", { summary: "" }], ["a", { summary: 5 }], ["a", { summary: null }], ["a", { summary: "x".repeat(241) }],
    ["a", { look: { head: "pip", palette: "fern" } }], ["a", { look: { head: "bad" } }], ["a", { look: null }], ["a", { look: undefined }], ["a", { clarificationInstructions: " ask " }], ["a", { clarificationInstructions: "" }], ["a", { clarificationInstructions: "x".repeat(4001) }], ["a", { clarificationInstructions: "x".repeat(4000) }], ["a", { clarificationInstructions: 5 }], ["a", { clarificationInstructions: null }],
    ["a", { voice: null }], ["a", { voice: { tts: { provider: "openai" } } }], ["a", { voice: {} }], ["a", { voice: { nope: 1 } }], ["b", { voice: null }], ["a", { bubbleColor: null }], ["a", { bubbleColor: "" }], ["a", { bubbleColor: "#AABBCC" }], ["a", { bubbleColor: "red" }], ["b", { bubbleColor: "#AABBCC" }],
    ["a", {}], ["a", null], ["a", undefined], ["nope", { name: "x" }], [5, {}], ["a", { name: "Ok", role: "" }], ["a", { name: "Ok", voice: { nope: 1 } }], ["a", { name: "Ok", bubbleColor: "bad" }], ["a", { other: 1 }], ["a", { name: undefined }], ["a", "x"], ["a", []], ["a", 5]]) {
    let out;
    try { out = { ok: updated(updInput, id, data) }; } catch (error) { out = { error: String(error.message) }; }
    cases.push({ fn: "updateBot", input: updInput, args: encode([id, data]), ...out });
  }
  void agentList;
}

// A value of some size that the cases of a file hold more than once is written once, under `named`, and the cases name it.
function shared(cases) {
  const seen = new Map();
  const count = (value) => {
    if (!value || typeof value !== "object") return;
    const text = JSON.stringify(value);
    if (text.length >= 120) seen.set(text, (seen.get(text) ?? 0) + 1);
    for (const held of Array.isArray(value) ? value : Object.values(value)) count(held);
  };
  count(cases);
  const found = {};
  const keys = new Map();
  const swap = (value) => {
    if (!value || typeof value !== "object") return value;
    const text = JSON.stringify(value);
    if (seen.get(text) >= 2) {
      if (!keys.has(text)) {
        const key = `s${keys.size}`;
        keys.set(text, key);
        found[key] = null;
        found[key] = Array.isArray(value) ? value.map(swap) : Object.fromEntries(Object.entries(value).map(([name, held]) => [name, swap(held)]));
      }
      return { $named: keys.get(text) };
    }
    return Array.isArray(value) ? value.map(swap) : Object.fromEntries(Object.entries(value).map(([name, held]) => [name, swap(held)]));
  };
  return { cases: swap(cases), found };
}

for (const [name, every] of Object.entries(files)) {
  // The same case twice proves nothing more.
  const once = new Set();
  const all = every.filter((one) => {
    const text = JSON.stringify(one);
    return !once.has(text) && once.add(text);
  });
  const { cases, found } = shared(all);
  // A long run of one short unit is written as a marker the Rust test expands before it reads the file.
  const used = { ...Object.fromEntries(Object.entries(named).filter(([key]) => JSON.stringify(cases).includes(`{"$named":"${key}"}`))), ...found };
  const text = JSON.stringify({ now: NOW, named: used, cases }).replace(/(.{1,4}?)\1{49,}/gsu, (run, unit) => "\ue000" + run.length / unit.length + "\ue001" + unit + "\ue002");
  writeFileSync(join(here, "golden", name + ".json"), text + "\n");
  console.log(name, cases.length);
}
