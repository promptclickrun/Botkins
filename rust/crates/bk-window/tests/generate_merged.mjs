// Writes tests/golden/merged.json: what `handleUnifiedMergedSpaceCall` of desktop/desktop/main.mjs does for scripted
// merged spaces, with fake computers. The source of the function is cut from main.mjs itself, so it is the one that runs.
//   /opt/homebrew/opt/node@24/bin/node tests/generate_merged.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { asPerson } from "../../../../desktop/desktop/device-call.mjs";
import * as unified from "../../../../desktop/desktop/unified-hosts.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const main = readFileSync(join(here, "../../../../desktop/desktop/main.mjs"), "utf8").split("\n");
const start = main.findIndex((line) => line.startsWith("    const handleUnifiedMergedSpaceCall = async"));
let end = start;
while (main[end] !== "    };") end++;
const source = main.slice(start, end + 1).join("\n");
const build = new Function("d", `const { appSnapshot, parseMergedBuiltinSpaceId, hostOfId, unscopeId, LOCAL_HOST_ID, asPerson, remote, rescopeResult, combineMergedDesktopSpaceContent, link, settingsHost } = d;\n${source}\nreturn handleUnifiedMergedSpaceCall;`);

const spaces = [
  { id: "unified~builtin~today", builtin: "today", rev: 3, merged: { offlineCount: 1, sources: [{ hostId: "local", hostName: "This computer", rawSpaceId: "builtin:today" }, { hostId: "h1", hostName: "Studio", rawSpaceId: "builtin:today" }] } },
  { id: "unified~builtin~feed", builtin: "feed", rev: 1, merged: { offlineCount: 0, sources: [{ hostId: "h1", hostName: "Studio", rawSpaceId: "s-feed" }] } },
  { id: "unified~builtin~ideas", builtin: "ideas", rev: 0, merged: { offlineCount: 2, sources: [] } },
  { id: "plain", rev: 1 },
];
const probe = JSON.parse(JSON.stringify(unified.parseMergedBuiltinSpaceId("unified~builtin~today") ?? null));
const prefixed = probe !== null;
const merged = (name) => spaces.find((s) => s.builtin === name).id;

const content = { "local": { id: "builtin:today", panels: [{ id: "p1", title: "Mine" }], cards: [{ id: "c1", title: "One" }] }, "h1": { id: "builtin:today", panels: [{ id: "p2", title: "Theirs" }], cards: [{ id: "c2", title: "Two" }] } };
const scenarios = [
  { name: "read", settingsHost: "local", steps: [["spaces.read", merged("today")], ["spaces.read", merged("feed")], ["spaces.read", merged("ideas")], ["spaces.read", "plain"]] },
  { name: "read: one computer fails", settingsHost: "local", failing: ["h1"], steps: [["spaces.read", merged("today")]] },
  { name: "read: all fail", settingsHost: "local", failing: ["h1", "local"], steps: [["spaces.read", merged("today")]] },
  { name: "seen", settingsHost: "local", steps: [["link.spaces.seen", merged("today")], ["link.spaces.seen", merged("today"), "~h1~item9"], ["link.spaces.seen", merged("today"), "item3"], ["link.spaces.seen", merged("feed"), "item3"], ["link.spaces.seen", "plain"]] },
  { name: "here", settingsHost: "local", included: ["h1", "h2"], steps: [["link.spaces.here", null], ["link.spaces.here", merged("today")], ["link.spaces.here", merged("today"), "~h1~panel7"], ["link.spaces.here", merged("today"), "panel8"], ["link.spaces.here", "plain"]] },
  { name: "notify", settingsHost: "local", steps: [["link.spaces.notify", merged("today"), { kind: "x" }], ["link.spaces.notify", "plain", {}]] },
  { name: "arrange", settingsHost: "local", serverId: "srv-1", steps: [
    ["link.spaces.arrange", { order: [merged("today"), "~h1~s7", "s8", merged("feed")], pinned: [merged("today"), "~h1~s7", "s8", merged("today"), "", 5] }],
    ["link.spaces.arrange", { order: [], pinned: [] }],
    ["link.spaces.arrange", "nothing"],
  ] },
  { name: "arrange: no server id", settingsHost: "local", steps: [["link.spaces.arrange", { order: ["s8"], pinned: ["s8"] }]] },
  { name: "new panel", settingsHost: "h1", steps: [
    ["spaces.newPanel", { spaceId: merged("today"), hostId: "local", botId: "~h1~bot1", title: "t" }],
    ["spaces.newPanel", { spaceId: merged("today"), botId: "~h1~bot1", projectId: "~h1~p1", panelId: "~h1~pp" }],
    ["spaces.ask", { spaceId: merged("today"), title: "q" }],
    ["spaces.newPanel", { spaceId: merged("ideas"), title: "t" }],
    ["spaces.newPanel", { spaceId: "plain", title: "t" }],
    ["spaces.newPanel", { spaceId: merged("feed"), hostId: "local" }],
  ] },
  { name: "new panel: settings host here", settingsHost: "local", steps: [["spaces.ask", { spaceId: merged("today"), botId: "b1", projectId: 4 }]] },
  { name: "move panel", settingsHost: "local", steps: [
    ["spaces.movePanel", "~h1~panel1", { spaceId: merged("today"), before: "~h1~panel2" }],
    ["spaces.movePanel", "~h1~panel1", { spaceId: merged("today"), before: "panel3", standalone: true }],
    ["spaces.movePanel", "panel1", { spaceId: merged("today"), before: "panel3" }],
    ["spaces.movePanel", "panel1", { spaceId: merged("feed") }],
    ["spaces.movePanel", "panel1", { spaceId: "plain" }],
  ] },
];

const out = [];
for (const s of scenarios) {
  const log = [];
  const failing = new Set(s.failing ?? []);
  const remote = {
    callHost: async (id, name, args) => {
      log.push(["host", id, name, args]);
      if (failing.has(id)) throw new Error("offline");
      return name === "spaces.read" ? JSON.parse(JSON.stringify(content[id])) : { id: "~~" + name, fromHost: id };
    },
    includedHosts: () => (s.included ?? []).map((id) => ({ id })),
  };
  const call = build({
    appSnapshot: () => ({ spaces }), parseMergedBuiltinSpaceId: unified.parseMergedBuiltinSpaceId, hostOfId: unified.hostOfId, unscopeId: unified.unscopeId,
    LOCAL_HOST_ID: unified.LOCAL_HOST_ID, asPerson, remote, rescopeResult: unified.rescopeResult,
    combineMergedDesktopSpaceContent: unified.combineMergedDesktopSpaceContent, link: { status: () => ({ serverId: s.serverId ?? null }) }, settingsHost: s.settingsHost,
  });
  const results = [];
  for (const [name, ...args] of s.steps) {
    const before = log.length;
    // The handler of the call's own name, which is what the merged code calls whatever it does.
    const localFn = async (...given) => {
      log.push(["local", name, given]);
      if (failing.has("local")) throw new Error("broken");
      return name === "spaces.read" ? JSON.parse(JSON.stringify(content.local)) : { id: "~~" + name, fromHost: "local" };
    };
    try {
      const value = await call(name, args, localFn);
      results.push({ value: value === undefined ? null : value, log: log.slice(before) });
    } catch (error) {
      results.push({ error: String(error.message), log: log.slice(before) });
    }
  }
  out.push({ ...s, spaces, results });
}
writeFileSync(join(here, "golden", "merged.json"), JSON.stringify(out, null, 1) + "\n");
console.log(`${out.length} scenarios, ${out.reduce((n, c) => n + c.steps.length, 0)} steps (merged prefix understood: ${prefixed})`);
