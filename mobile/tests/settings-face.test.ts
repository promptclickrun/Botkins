// Settings on the phone before and after Face, against the list scanned before the change
// (desktop/test/fixtures/settings-before-face.json). Whatever is no longer here is in RETIRED with
// its reason, everything else is found by search, and older links open somewhere useful.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { controlFor, CONTROLS } from "../src/features/settings/controls";
import { allowsRoute, directory, settingsResults } from "../src/features/settings/directory";

const here = (path: string) => new URL("../" + path, import.meta.url);
const before = JSON.parse(readFileSync(here("../desktop/test/fixtures/settings-before-face.json"), "utf8")).phone as { destinations: Record<string, string>; routes: string[]; controls: Record<string, string[]> };
const capabilities = ["model-failover-v1", "teams-v1", "permissions-v1", "model-router-v1", "voice-v1", "personalities-v1", "orchestration-rules-v1", "decision-routing-v1", "local-voice-models-v1", "hooks-v1",
  "credentials-v1", "claude-artifacts-v1", "proactive-agent-v2", "node-remote-v1"];
const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities };
const rows = () => directory(owner).flatMap((group) => group.rows);

const RETIRED = {
  destinations: { tabs: "the tab bar is gone" } as Record<string, string>,
  controls: {
    "When you select a bot": "choosing a bot always opens its Main chat",
    "Chats in Inbox": "the Inbox is gone; what needs you shows on the bot",
    "Threads side menu": "the side menu is gone; threads are on the bot's page",
    "Your spaces": "part of the computer's side menu",
  } as Record<string, string>,
};
/** Rows that report something or are a button on another screen. They are not settings to search for. */
const NOT_SETTINGS = new Set(["Advanced.tsx", "ClaudeArtifacts.tsx", "Diagnostics.tsx", "Energy.tsx", "Feedback.tsx", "GadgetPage.tsx", "General.tsx", "Harness.tsx", "HostComputerUse.tsx", "ImageGen.tsx", "InstallBotsPicker.tsx", "LocationTimeZone.tsx"]);
const REPORTS = /^No |^Update your computer$|^Bound computer|^Open Settings$/;

function controlsNow() {
  const dir = here("src/features/settings/");
  return Object.fromEntries(readdirSync(dir).filter((file) => file.endsWith(".tsx")).map((file) => [file,
    [...readFileSync(new URL(file, dir), "utf8").matchAll(/<(?:Row|ChoiceMenu|Segmented)\b[^>]*?\btitle="([^"]+)"/gs)].map((match) => match[1])]));
}

test("every page from before Face is still listed, or retired for a reason", () => {
  const now = new Map(rows().map((row) => [row.key, row.title]));
  const gone = Object.keys(before.destinations).filter((key) => !now.has(key));
  assert.deepEqual(gone.filter((key) => !RETIRED.destinations[key]), []);
  assert.deepEqual(Object.keys(RETIRED.destinations).filter((key) => now.has(key)), []);
  for (const [key, title] of Object.entries(before.destinations)) if (now.has(key)) assert.equal(now.get(key), title);
});

test("every settings link from before Face still opens", () => {
  for (const route of before.routes) assert.ok(existsSync(here("src/app/" + route + ".tsx")), route);
  for (const old of ["tabs", "destinations"]) assert.match(readFileSync(here(`src/app/settings/${old}.tsx`), "utf8"), /Redirect href="\/settings\/appearance"/);
  assert.equal(allowsRoute(owner, "settings/appearance"), true);
});

test("every control from before Face is still here, or retired for a reason", () => {
  const now = new Set(Object.values(controlsNow()).flat());
  const missing = [...new Set(Object.values(before.controls).flat())].filter((title) => !now.has(title));
  assert.deepEqual(missing.sort(), Object.keys(RETIRED.controls).sort());
  const appearance = readFileSync(here("src/features/settings/Appearance.tsx"), "utf8");
  for (const words of ["StartScreenSetting", "Name tag", "settings/tabs"]) assert.ok(!appearance.includes(words), words);
});

test("search finds every setting that is left, and names it", () => {
  const all = directory(owner);
  const indexed = new Set(Object.values(CONTROLS).flat());
  const titles = new Set(rows().map((row) => row.title));
  for (const [file, names] of Object.entries(controlsNow())) if (!NOT_SETTINGS.has(file))
    for (const name of names) if (!REPORTS.test(name)) assert.ok(indexed.has(name) || titles.has(name), name + " in " + file + " is missing from controls.ts");
  for (const [key, names] of Object.entries(CONTROLS)) for (const name of names) {
    assert.ok(settingsResults(all, name)[0]?.rows.some((row) => row.key === key), name + " finds " + key);
    assert.ok(controlFor(key, name));
  }
  assert.match(settingsResults(all, "haptics")[0].rows[0].subtitle ?? "", /Haptics$/);
  for (const words of [...Object.keys(RETIRED.controls), "start screen", "name tag", "tab bar"]) assert.deepEqual(settingsResults(all, words), [], words);
});

test("the Marketplace's list is part of Settings", () => {
  assert.equal(settingsResults(directory(owner), "marketplace")[0].rows[0].href, "/market/added");
});
