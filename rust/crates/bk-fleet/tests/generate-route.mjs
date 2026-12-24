// Where calls go, from the real routeUnifiedCall. Imported by generate-state.mjs.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, "../../../../desktop/desktop");
const U = await import(join(desk, "unified-hosts.mjs"));
const O = await import(join(desk, "owner-calls.mjs"));
const plain = (value) => (value === undefined ? null : JSON.parse(JSON.stringify(value)));
const src = readFileSync(join(desk, "unified-hosts.mjs"), "utf8");
const route = (name, args, opts) => { try { return plain(U.routeUnifiedCall(name, structuredClone(args), opts)); } catch (error) { return { error: String(error.message) }; } };
const sha = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);

function setNames(name) {
  const i = src.indexOf("const " + name + " = new Set([");
  return [...src.slice(i, src.indexOf("]);", i)).replace(/\/\/[^\n]*/g, "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
}
const routeText = src.slice(src.indexOf("export function routeUnifiedCall"), src.indexOf("export function diffRemoteNotifications"));
const mentioned = [...routeText.matchAll(/"([A-Za-z][A-Za-z.]+)"/g)].map((m) => m[1]);
const names = [...new Set([...setNames("HOST_SCOPED_CALLS"), ...setNames("SETTINGS_ONLY"), ...setNames("PEOPLE_GRAPH_CALLS"), ...setNames("FIRST_ID_ONLY_ROUTED_METHODS"), ...O.OWNER_CALLS, ...mentioned,
  "markChatsRead", "reorderBots", "link.chats.orderSections", "channelRemoteBots", "channelBind", "channelUpdate", "channelAdd", "simulators.open", "simulators.hosts", "simulators.install", "simulators.boot", "setModel", "testProjectRouting", "speak", "previewLiveVoice",
  "models", "providers", "providerUsage", "consumeProviderResetCredit", "learningPolicy", "setLearningPolicy", "personalities", "setPersonality", "walletProfile", "shopWalletStatus", "createChat", "sendMessage", "someOtherCall", "inboxTodos", "improvementRead", "improvementMutate", "nodeShareProject", "market.recipeDraftInstall", "nothing"])];

const shapes = [
  [], ["rh~h2~x"], ["local1", { a: "rh~h3~y" }], [{ hostId: "h2", a: 1 }], [{ hostId: "local" }, "k"], [["rh~h2~a", "b", "rh~h3~c", ""]],
  [{ botId: "rh~h2~b", kind: "imessage", botHostId: " h3 " }, "rh~h2~b"], [null, { hostId: "h2" }], [{ chatId: "rh~h2~c", hostId: "h3" }],
  ["rh~h2~x", { task: "rh~h2~t", agent: { botId: "rh~h2~b" } }, 3], [{ agent: { botId: "rh~h2~b" }, enabled: true }], ["bot", "rh~h2~b", { hostId: "h4" }],
  [null], ["plain text rh~h2~x", { form: "rh~h3~z" }],
];
const optionSets = [{}, { settingsHost: "h2" }, { settingsHost: "h2", availableHostIds: ["h3"] }, { settingsHost: "" }];
const sweep = names.map((name) => {
  const all = [];
  for (const opts of optionSets) for (const args of shapes) all.push(route(name, args, opts));
  return [name, "sha:" + sha(JSON.stringify(all))];
});

const H = (hostId, args = [], name = "x") => ({ hostId, name, args });
const hand = [];
const add = (name, args, opts = {}) => hand.push({ name, args: plain(args), opts, out: route(name, args, opts) });
const S = { settingsHost: "h2" };
// settings, wallet, model lists
for (const opts of [{}, S, { settingsHost: "h2", availableHostIds: [] }]) {
  add("walletProfile", [{ name: "rh~h3~x" }], opts); add("shopWalletAction", ["rh~h3~x"], opts); add("learningPolicy", ["rh~h3~b"], opts); add("learningPolicy", [""], opts); add("learningPolicy", ["local-b"], opts);
  add("setLearningPolicy", [{ agent: { botId: "rh~h3~b", x: 1 }, enabled: true }], opts); add("setLearningPolicy", [{ agent: { botId: "b" } }], opts); add("setLearningPolicy", [{ enabled: true }], opts); add("setLearningPolicy", [{ agent: {} }], opts);
  add("models", [{ hostId: "h3", refresh: true }], opts); add("models", [{ hostId: "h3" }], opts); add("models", [{ hostId: "h3" }, "extra"], opts); add("models", [{ hostId: "local" }], opts); add("models", [{ refresh: true }], opts); add("models", [], opts);
  add("providers", [true, { hostId: "h3" }], opts); add("providers", [true, { hostId: "h3" }, 4], opts); add("providers", [{ hostId: "h3" }], opts); add("providerUsage", [{ refresh: true, hostId: "h3" }], opts); add("providerUsage", [{ hostId: "h3" }], opts);
  add("consumeProviderResetCredit", [{ hostId: "h3", id: "c" }], opts); add("consumeProviderResetCredit", [{ id: "c" }], opts); add("consumeProviderResetCredit", [], opts);
  add("setModel", ["avatar", "x"], opts); add("setModel", ["default", { hostId: "h3" }, "m", "extra"], opts); add("setModel", ["bot", { hostId: "h3" }, "m"], opts); add("setModel", ["bot", "rh~h3~b", "m", { x: "rh~h3~z" }], opts); add("setModel", ["botBackup", "rh~h3~b", "m"], opts); add("setModel", ["chat", "rh~h3~c", "m"], opts);
  add("setModel", ["chat", "c1", "m"], opts); add("setModel", ["routine", "rh~h3~c", "m"], opts); add("setModel", ["default", null, "m"], opts); add("setModel", [], opts);
  add("personalities", [null], opts); add("personalities", [], opts); add("personalities", ["rh~h3~b"], opts); add("setPersonality", ["rh~h3~b", "calm"], opts); add("setPersonality", ["b", "calm"], opts); add("market.personalityList", [null], opts);
  add("botProfile", ["rh~h3~b"], opts); add("botProfile", ["b"], opts); add("setBotProfile", ["rh~h3~b", { about: "rh~h4~q" }], opts); add("changeChatGoal", ["rh~h3~c", { agent: { botId: "rh~h3~b", x: "rh~h4~y" }, goal: "g" }, 9], opts); add("changeChatGoal", ["rh~h3~c", { goal: "g" }], opts);
  add("projectNotebook", ["rh~h3~p", { task: "rh~h3~t", q: "x" }, 5], opts); add("projectNotebook", ["rh~h3~p", { task: "rh~h4~t" }], opts); add("projectNotebook", ["p", { task: "rh~h3~t" }], opts); add("saveProjectNote", ["rh~h3~p", "note rh~h4~z"], opts);
  add("respond", ["rh~h3~r", "answer rh~h4~z"], opts); add("spaces.dbQuery", ["rh~h3~s", "select 1"], opts); add("spaces.dbQuery", ["s", "select 1"], opts); add("computerUse", ["x"], opts);
  add("markChatsRead", [["rh~h3~a", "b", "rh~h3~c", "rh~h4~d", "", null, 5]], opts); add("markChatsRead", [[]], opts); add("markChatsRead", ["x"], opts); add("reorderBots", [["rh~h3~a", "b"]], opts); add("link.chats.orderSections", [["b", "rh~h3~a", "c"]], opts);
  add("channelRemoteBots", [], opts); add("channelRemoteBots", [{ hostId: "h3" }], opts); add("channelRemoteBots", ["rh~h3~c"], opts); add("channelRemoteBots", ["c"], opts); add("channelRemoteBots", [["rh~h3~c"]], opts);
  add("channelBind", ["rh~h3~c", "rh~h3~b"], opts); add("channelBind", ["rh~h3~c", "b"], opts); add("channelBind", ["c", "rh~h3~b"], opts); add("channelBind", ["rh~h3~c"], opts);
  add("channelBind", ["rh~h3~c", "rh~h4~b", " h4 "], opts); add("channelBind", ["rh~h3~c", "rh~h3~b", "h3"], opts); add("channelBind", ["rh~h3~c", "b", { botHostId: " h4 ", keep: 1 }], opts); add("channelBind", ["c", "rh~h4~b", { botHostId: "h4" }], opts); add("channelBind", ["rh~h3~c", "", { botHostId: "h4" }], opts); add("channelBind", ["rh~h3~c", "b", { x: 1 }], opts);
  add("channelUpdate", ["rh~h3~c", { botHostId: "h4", botId: "rh~h4~b", botName: "n", botHostName: "m", paused: true }, "z"], opts); add("channelUpdate", ["rh~h3~c", { botHostId: "h3", botId: "rh~h3~b", botName: "n", botHostName: "m" }], opts); add("channelUpdate", ["c", { botHostId: "h4" }], opts);
  add("channelUpdate", ["rh~h3~c", { botId: "rh~h4~b" }], opts); add("channelUpdate", ["rh~h3~c", { botId: "rh~h3~b" }], opts); add("channelUpdate", ["rh~h3~c", { name: "x" }], opts); add("channelUpdate", ["rh~h3~c", ["x"]], opts);
  add("channelAdd", [{ kind: "iMessage", botHostId: "h4", botId: "rh~h4~b", hostId: "h3", extra: 1 }, "e"], opts); add("channelAdd", [{ kind: "imessage", botHostId: "h3", botId: "rh~h3~b", botName: "n", botHostName: "m", hostId: "h3" }], opts); add("channelAdd", [{ kind: "imessage", botHostId: " h2 ", botId: "b" }], opts);
  add("channelAdd", [{ kind: "telegram", botId: "rh~h3~b", token: "t rh~h4~x" }], opts); add("channelAdd", [{ kind: "telegram", hostId: "h3", botId: "rh~h3~b" }], opts); add("channelAdd", [{ kind: "telegram", hostId: "h3", botId: "rh~h4~b" }], opts); add("channelAdd", [{ kind: "telegram", hostId: "local", botId: "b" }], opts);
  add("channelAdd", [{ kind: "telegram", botId: "b" }], opts); add("channelAdd", [{ kind: "telegram" }], opts); add("channelAdd", [{ hostId: "h3", kind: null }], opts); add("channelAdd", [["x"]], opts);
  add("channelsList", [], opts); add("channelPairList", [], opts); add("channelPairList", ["rh~h3~c"], opts); add("channelLogs", [], opts); add("channelLogs", ["rh~h3~c", 20], opts); add("channelLogs", ["c"], opts);
  add("simulators.open", [{ chatId: "rh~h3~c", hostId: "all", device: "d" }, 1], opts); add("simulators.open", [{ chatId: "c", hostId: "local" }], opts); add("simulators.open", [{ hostId: "all" }], opts); add("simulators.open", [], opts); add("simulators.open", ["x"], opts);
  add("simulators.hosts", [{ chatId: "rh~h3~c" }], opts); add("simulators.install", [{ chatId: "rh~h3~c" }, 2], opts); add("simulators.boot", [{ chatId: "rh~h3~c", hostId: "local", id: "x" }, 7], opts); add("simulators.boot", [{ id: "x", hostId: "h4" }], opts); add("simulators.boot", [{ chatId: "c", id: "x" }], opts); add("simulators.boot", [5], opts); add("simulators.list", [], opts);
  add("peopleList", [], opts); add("peopleSave", [{ name: "rh~h3~x" }], opts); add("peopleRead", ["rh~h3~x"], opts); add("peopleMerge", [{ hostId: "h3" }], opts);
  add("addBot", [{ hostId: "h3", name: "b", sectionId: "rh~h3~s", more: ["rh~h3~m", "rh~h4~m"] }, "rh~h3~z"], opts); add("addBot", [{ hostId: "local", name: "b" }], opts); add("addBot", [{ name: "b" }], opts); add("createProject", [{ hostId: "h4" }], opts); add("addBot", [{ hostId: "" }], opts); add("addBot", [{ hostId: 5 }], opts);
  add("testProjectRouting", ["rh~h3~p", "msg rh~h4~z", "model"], opts); add("testProjectRouting", ["rh~h3~p", "msg"], opts); add("testProjectRouting", ["rh~h3~p"], opts); add("testProjectRouting", ["p", "msg"], opts); add("testProjectRouting", [], opts); add("testProjectRouting", [null, "m", "x"], opts);
  add("speak", ["hello rh~h3~z"], opts); add("speak", ["hi", { botId: "rh~h3~b", voice: "v" }, "extra"], opts); add("speak", ["hi", { hostId: "h3", voice: "v" }], opts); add("speak", ["hi", { hostId: "h3", botId: "b" }], opts); add("speak", ["hi", { hostId: "local" }], opts); add("speak", ["hi", { botId: "b", hostId: "h3" }], opts); add("speak", ["hi", null], opts); add("speak", ["hi", { hostId: "" }], opts); add("speak", [], opts);
  add("previewLiveVoice", [{ botId: "rh~h3~b", x: 1 }, "z"], opts); add("previewLiveVoice", [{ botId: "b" }], opts); add("previewLiveVoice", [{ voice: "v" }], opts); add("previewLiveVoice", [], opts);
  add("market.recipeDraftInstall", ["d", { botIds: ["rh~h2~a", "rh~h2~b"], x: 1 }, 3], opts); add("market.recipeDraftInstall", ["d", { botIds: ["rh~h2~a", "b"] }], opts); add("market.recipeDraftInstall", ["d", { botIds: [] }], opts); add("market.recipeDraftInstall", ["d", { name: "x" }], opts);
  add("nodeShareProject", ["rh~h2~p", { to: "n" }, 4], opts); add("nodeShareProject", ["rh~h3~p", { to: "n" }], opts); add("nodeShareProject", ["p", { to: "n" }], opts); add("nodeShareProject", [], opts);
  add("saveSkill", [{ name: "rh~h3~x" }], opts); add("hostResources", [], opts); add("team", [], opts); add("setHostName", ["rh~h3~x"], opts); add("credentialGrants", [{ botId: "rh~h3~b" }], opts); add("saveSavedCredential", [{ label: "rh~h3~x" }], opts); add("workspaceStats", [], opts); add("routerStatus", [], opts); add("providerConfigure", ["x"], opts); add("inboxTodos", [], opts); add("improvementRead", [], opts); add("improvementMutate", [], opts);
  add("sendMessage", ["rh~h3~c", "hello rh~h4~x"], opts); add("sendMessage", ["c", "hello"], opts); add("sendMessage", [{ chatId: "rh~h3~c", nested: { botIds: ["rh~h3~b", "rh~h4~d", "q"], x: ["rh~h3~z"] } }, "keep"], opts); add("sendMessage", [{ hostId: "local", chatId: "rh~h3~c" }], opts);
  add("sendMessage", [{ a: { b: { c: { d: { e: { f: { chatId: "rh~h3~deep" } } } } } } }], opts); add("sendMessage", [[[["rh~h3~x"]]]], opts); add("sendMessage", [1, null, true], opts); add("sendMessage", [], opts); add("setPreferences", [{ x: 1 }], opts); add("providers", [], opts); add("usage", [], opts); add("skills", [], opts);
  for (const name of ["createTopicChannel", "updateTopicChannel"]) for (const bots of [["rh~h3~a"], ["rh~h3~a", "rh~h3~b"], ["rh~h3~a", "b"], ["a"], [], ["rh~h4~a"], ["", "a"], [5], "rh~h3~a", null])
    for (const channel of name === "createTopicChannel" ? [[]] : [["rh~h3~c"], ["c"], [""], [null]]) add(name, [...channel, bots, "rh~h4~title", "rh~h3~purpose", "more"], opts);
  add("computerUseSettings", [], opts); add("setPreferences", [{ computerUse: { enabled: true } }], opts); add("setModel", ["computerUse", null, "m"], opts); add("setPreferences", [{ computerUse: true, other: "rh~h3~q" }], opts);
}
writeFileSync(join(here, "golden", "routes.json"), JSON.stringify({ shapes: plain(shapes), optionSets, sweep, hand }));
console.log("routes written", names.length, "names,", hand.length, "cases");
