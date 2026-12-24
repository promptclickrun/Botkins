// Settings that take something away ask first: Node host (a rule, a grant, all grants, the conversion
// and the node host itself) and Storage's downloaded faces. Cancel does nothing, and the button named
// after the act does it once. Storage also says why it could not work out what to clean up, and Team
// opens on the people unless someone is waiting. The built window (npm run build first) in a browser,
// with a made-up computer. Run from desktop with CHROMIUM_PATH.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { defaultSettings } from "../desktop/preferences.mjs";
import { atHome, openPlace } from "./welcome-helper.mjs";
import { starterBots } from "./starter.mjs";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const types = { ".js": "application/javascript", ".css": "text/css", ".html": "text/html", ".svg": "image/svg+xml", ".png": "image/png" };
const at = Date.now();
const grant = (id, bot) => ({ id, sourceHostName: "Studio Mac", sourceBotId: id, sourceBotName: bot, operation: "fs.list", resourceId: "p", resourceName: "Fieldnotes", until: null, createdAt: at });
const node = {
  enabled: true, name: "Sample computer", status: "online", online: true, paused: false, wholeComputer: false, capabilitiesVersion: 1, sharedProjects: [], availableProjects: [],
  execPolicy: { mode: "ask", allowlist: [{ id: "rule", pattern: "git", botId: "*" }] }, grants: [grant("one", "Glory"), grant("two", "Alfie")], auditLog: [], lastCompleted: null,
  conversion: { activeJob: null, snapshot: { id: "snapshot", path: "/sample/snapshot", createdAt: at, botCount: 2, chatCount: 3, nodeName: "Sample computer" } },
};
const team = {
  name: "Sample team", invites: [], audit: [], people: [], requests: [], roles: [{ id: "r", name: "Member", bots: "all", perms: { agents: ["view"] } }], groups: [{ id: "g_everyone", name: "Everyone", roleId: "r" }],
  members: [{ id: "m", name: "Blake Ortiz", groupId: "g_everyone", joinedAt: at, deviceIds: [], devices: [] }],
};

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
const page = await browser.newPage({ viewport: { width: 1180, height: 900 }, reducedMotion: "reduce" });
page.setDefaultTimeout(20_000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
await page.route("**/*", (route) => {
  const url = new URL(route.request().url());
  const file = join(dist, url.pathname === "/" ? "index.html" : url.pathname);
  if (url.origin !== "http://localhost" || !file.startsWith(dist) || !existsSync(file)) return route.abort();
  return route.fulfill({ contentType: types[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
});
await page.addInitScript(({ state, node, team }) => {
  window.asked = [];
  window.team = team;
  window.pruneFails = true;
  const act = (name, answer) => async (...args) => (window.asked.push([name, ...args]), structuredClone(answer));
  const known = {
    snapshot: async () => structuredClone(state), subscribe: () => () => {},
    providers: async () => [{ id: "copilot", name: "GitHub Copilot", description: "", enabled: true, default: true, installed: true, connected: true, signIn: "browser" }],
    models: async () => [], importableAgents: async () => [], profileStatus: async () => ({ connected: false }), externalAgentsOverview: async () => ({ principals: [] }),
    installedFaces: async () => [{ id: "sample", name: "Sample", version: "1", path: "", url: "" }], purgeFaces: act("purgeFaces", []),
    nodeStatus: async () => structuredClone(node), nodeRemoveAllowlistRule: act("nodeRemoveAllowlistRule", node), nodeRevokeGrant: act("nodeRevokeGrant", node),
    nodeConvertUndo: act("nodeConvertUndo", { nodeHost: node }), nodeDisconnect: act("nodeDisconnect", node), team: async () => structuredClone(window.team),
    workspaceStats: async () => ({ bytes: 9e6, runsBytes: 7e6, runCount: 11, chatCount: 5, trimmedRuns: 0, oldestRunAt: 1, newestRunAt: 2, archiveDir: null }),
    workspacePrune: async () => {
      if (window.pruneFails) throw new Error("The workspace is busy.");
      return { mode: "trim", keepDays: 30, keepRuns: 200, dryRun: true, beforeBytes: 9e6, afterBytes: 4e6, savedBytes: 5e6, trimmedCount: 1, deletedCount: 0, affectedCount: 1, archivePath: null };
    },
  };
  window.botkins = new Proxy(known, { get: (all, name) => all[name] ?? (typeof name === "string" && /^(on|subscribe)/.test(name) ? () => () => {} : async () => undefined) });
}, {
  node, team,
  state: {
    settings: { ...defaultSettings, onboarded: true, aiSharing: "allow", appearance: { ...defaultSettings.appearance, theme: "light" } },
    bots: starterBots, chats: [], requests: [], sections: [], runs: [], streams: {}, intents: {}, panels: [], projects: [], tasks: [], skills: [],
    workflows: [], workflowRuns: [], mcpServers: [], plugins: [], phones: { revision: 1 }, remote: { using: null, hosts: [], selection: 1, localName: "Sample computer" }, nodeHost: node,
  },
});

try {
  await page.goto("http://localhost/");
  await atHome(page);
  await openPlace(page, "Settings");
  const settings = page.getByRole("dialog", { name: "Settings" });
  const calls = () => page.evaluate(() => window.asked.splice(0));
  /** The button asks; Cancel does nothing; the dialog's own button does it once. */
  const asksFirst = async (button, title, verb, expected) => {
    const question = page.getByRole("dialog", { name: title });
    await button.click();
    await question.getByRole("button", { name: "Cancel", exact: true }).click();
    await question.waitFor({ state: "hidden" });
    assert.deepEqual(await calls(), [], title + " Cancel does nothing");
    await button.click();
    await question.getByRole("button", { name: verb, exact: true }).click();
    await question.waitFor({ state: "hidden" });
    await page.waitForFunction(() => window.asked.length);
    assert.deepEqual(await calls(), [expected], title + " does it once");
  };
  const button = (name) => settings.getByRole("button", { name, exact: true });

  await settings.getByRole("tab", { name: "Advanced", exact: true }).click();
  await settings.getByRole("button", { name: /^Node host/ }).click();
  await asksFirst(button("Remove git"), "Remove git?", "Remove", ["nodeRemoveAllowlistRule", "rule"]);
  await asksFirst(button("Revoke").first(), "Revoke this grant?", "Revoke", ["nodeRevokeGrant", "one"]);
  await asksFirst(button("Revoke all"), "Revoke all grants?", "Revoke all", ["nodeRevokeGrant", null]);
  await settings.locator("summary", { hasText: "More" }).click();
  await asksFirst(button("Undo conversion"), "Undo the conversion?", "Undo", ["nodeConvertUndo", { snapshotId: "snapshot" }]);
  await asksFirst(button("Disconnect"), "Disconnect this node host?", "Disconnect", ["nodeDisconnect"]);
  console.log("Node host asks before it removes, revokes, undoes or disconnects.");

  await settings.getByRole("tab", { name: "Devices", exact: true }).click();
  await settings.getByRole("button", { name: /^Storage/ }).click();
  await settings.getByText("The workspace is busy.", { exact: false }).waitFor();
  await page.evaluate(() => { window.pruneFails = false; });
  await button("Try again").click();
  await settings.getByText("1 run · frees", { exact: false }).waitFor();
  await asksFirst(button("Remove all downloaded faces"), "Remove all downloaded faces?", "Remove all", ["purgeFaces"]);
  console.log("Storage says what went wrong, tries again, and asks before it removes the faces.");

  const openTeam = async () => {
    await settings.getByRole("tab", { name: "Team & people", exact: true }).click();
    await settings.getByRole("button", { name: /^Team\b/ }).first().click();
  };
  await openTeam();
  assert.equal(await settings.getByRole("tab", { name: "Members", exact: true }).getAttribute("aria-selected"), "true");
  await settings.getByText("Blake Ortiz", { exact: true }).waitFor();
  await page.evaluate(() => { window.team.requests = [{ id: "q", name: "Casey", platform: "ios", kind: "phone", at: Date.now(), inviteId: "i" }]; });
  await openTeam();
  await settings.getByText("Casey", { exact: true }).waitFor();
  assert.equal(await settings.getByRole("tab", { name: /^Requests/ }).getAttribute("aria-selected"), "true");
  console.log("Team opens on Members, and on Requests while someone is waiting.");
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
