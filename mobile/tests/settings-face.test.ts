// Settings on the phone before and after Face, against the list scanned before the change
// (desktop/test/fixtures/settings-before-face.json). Whatever is no longer here is in RETIRED with
// its reason, everything else is found by search, and older links open somewhere useful.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { controlFor, CONTROLS, controlsOn } from "../src/features/settings/controls";
import { allowsRoute, directory, settingsResults } from "../src/features/settings/directory";
import { controlTitles, scanControls } from "./settings-scan";

const here = (path: string) => new URL("../" + path, import.meta.url);
const before = JSON.parse(readFileSync(here("../desktop/test/fixtures/settings-before-face.json"), "utf8")).phone as { destinations: Record<string, string>; routes: string[]; controls: Record<string, string[]> };
const capabilities = ["model-failover-v1", "teams-v1", "permissions-v1", "model-router-v1", "voice-v1", "personalities-v1", "orchestration-rules-v1", "decision-routing-v1", "local-voice-models-v1", "hooks-v1",
  "credentials-v1", "claude-artifacts-v1", "proactive-agent-v2", "node-remote-v1"];
const owner = { owner: true, agents: true, manage: true, chat: true, tools: true, skills: true, ios: true, quiet: true, access: true, capabilities };
const rows = () => directory(owner).flatMap((group) => group.rows);

const RETIRED = {
  destinations: { tabs: "the tab bar is gone" } as Record<string, string>,
  controls: {
    "Name tag": "it was drawn on the old chat header; a Face chat names its bot in the header",
    "Tabs": "the tab bar is gone",
    "When you select a bot": "choosing a bot always opens its Main chat",
    "Chats in Inbox": "the Inbox is gone; what needs you shows on the bot",
    "Threads side menu": "the side menu is gone; threads are on the bot's page",
    "Harness and tool loading": "a second link to Tools and context, which is under Advanced",
    "Other harnesses": "Botkins runs on its own harness, so there is nothing to choose",
    "Harness engine": "Botkins runs on its own harness, so there is nothing to choose",
    "Installed on your computer": "the version of a harness program, which is no longer offered",
    "Your spaces": "part of the computer's side menu",
    "Hide the side column": "part of the computer's side menu",
    "Computer settings": "a second link to the computer's page, which is under Computers",
    "Saved runs": "said under Workspace size",
    "Saved capability menus": "a count nobody could act on; Clear cache still clears them",
    "Owner only": "a member reads one line instead of a row",
    "No bots yet": "an empty list shows nothing",
    "No bot yet": "an empty list shows nothing",
    "No installations bound": "it only stood in for an empty list; the page says how to add one",
  } as Record<string, string>,
};
/** Rows that are a button now, with the page that has it. */
const BUTTONS_NOW: Record<string, { to: string; file: string }> = {
  "Preview": { to: "Clean up…", file: "Storage.tsx" },
  "Refresh status": { to: "Check again", file: "ClaudeArtifacts.tsx" },
};
/** Pages that go by another name now, the same one as on the desktop. */
const RENAMED: Record<string, string> = { global: "Default model", harness: "Tools and context", runtime: "Running", access: "Bot access", tools: "MCP servers" };
/** Controls that go by another name now: the same choice, on the same page unless a note says otherwise. */
const RENAMED_CONTROLS: Record<string, string> = {
  "This computer": "Device simulators",
  "Built-in browser on this computer": "Built-in browser",
  "Keep running with its window closed": "Keep running when the window is closed",
  "Start when the computer starts": "Run at startup",
  "Auto-prune workspace": "Clean up automatically",
  "Keep running with its window closed": "Keep running when the window is closed",
  "Start when the computer starts": "Run at startup",
  "Show": "Usage shows",
  "Position after response completes": "When a reply finishes",
  "Proactive signals": "Send bot alerts to",
  "Auto-summarize": "Name chats automatically",
  "Personal continuity context": "Use what bots know about you",
  // Its home is Settings › People. Chat has it for a computer too old to have that page.
  "Share memory bank across bots": "Share across your bots",
  "A bot replies": "Replies",
  "A bot needs me": "Questions and approvals",
  "A routine finishes": "Routines",
  "A Botkins update is out": "Botkins updates",
  "Send a test": "Test notification",
  "Send test": "Test notification",
  "When arriving (enter)": "When I arrive",
  "When leaving (exit)": "When I leave",
  "Bound computer is no longer paired": "The computer for your places isn't paired any more",
};
/** Rows that are not a setting, by page. Every other row has to be found by search. */
const NOT_SETTINGS: Record<string, string[]> = {
  // What a page says when there is nothing to list, or when something has to happen first. Channels' is what has happened.
  // Update readings appear only in opted-in builds and have no user controls.
  "About.tsx": ["No recent commands.", "Phone updates", "Running", "Runtime"],
  "Channels.tsx": ["Activity"],
  "General.tsx": ["Couldn't load models"],
  "Github.tsx": ["No repositories yet"],
  "HostComputerUse.tsx": ["Choose a Decision model"],
  // What a preview build left: where the copy of the data is, and what going back can't promise.
  "Host.tsx": ["Data copy", "Going back"],
  "Location.tsx": ["Home and work time zones", "The computer for your places isn't paired any more", "Background location is off", "Update your computer", "No places yet"],
  "LocationTimeZone.tsx": ["Computer unavailable", "No matching time zones"],
  "Notifications.tsx": ["Open Settings"],
  "PermissionsSection.tsx": ["No flows yet", "No spaces yet", "None", "None right now"],
  // What was sent, and a way to send more.
  "Feedback.tsx": ["Open on GitHub", "Send another"],
  // The bot list shown while something is installed. It is not on a settings page.
  "InstallBotsPicker.tsx": ["Clear selection", "All bots", "No bots available"],
  // Readings. Search finds the page.
  "Diagnostics.tsx": ["Live Activity decryption", "Recent calls", "Notifications on phone", "Push setup note", "Computer", "Probe error", "Host serverId", "Host deviceId", "Key fingerprint", "Open probe with keychain",
    "BotkinsKeychainGroup", "Keychain status", "No accounts found", "Keychain read error", "Native module unavailable", "No pairings with key material", "App Group", "Match the keychain", "Last outcome",
    "Widget keychain read", "Matched key", "No widget read yet", "No Live Activities"],
  "Energy.tsx": ["Nothing started yet", "Day", "CPU time", "GPU time", "Screen brightness", "In front", "In the background", "Wi-Fi", "Cellular", "Signal", "No report yet"],
};

const controlsNow = () => scanControls(fileURLToPath(here("src/features/settings/")));

test("the scan reads a row whatever comes before its title", () => {
  const source = `const page = <Group>
    <Row leading={<IconTile icon={Phone} color={a > b ? "x" : "y"} />} title="After an icon" />
    <Row onToggle={(on) => void set({ on })} title="After a function" toggled />
    <Row trailing={<Row title="Inside" />} title={"In braces"}>text</Row>
    <Button title="Not a row" /><Row title={bot.name} subtitle="title=&quot;No&quot;" />
  </Group>;`;
  assert.deepEqual(controlTitles(source), ["After an icon", "After a function", "In braces", "Inside"]);
  const location = controlsNow()["Location.tsx"];
  assert.ok(location.includes("Home time zone"), "a real row with an icon before its title");
  assert.ok(Object.values(before.controls).flat().includes("Home time zone"), "and the list from before has it too");
});

test("every page from before Face is still listed, or retired for a reason", () => {
  const now = new Map(rows().map((row) => [row.key, row.title]));
  const gone = Object.keys(before.destinations).filter((key) => !now.has(key));
  assert.deepEqual(gone.filter((key) => !RETIRED.destinations[key]), []);
  assert.deepEqual(Object.keys(RETIRED.destinations).filter((key) => now.has(key)), []);
  for (const [key, title] of Object.entries(before.destinations)) if (now.has(key)) assert.equal(now.get(key), RENAMED[key] ?? title);
});

test("every settings link from before Face still opens", () => {
  for (const route of before.routes) assert.ok(existsSync(here("src/app/" + route + ".tsx")), route);
  for (const old of ["tabs", "destinations"]) assert.match(readFileSync(here(`src/app/settings/${old}.tsx`), "utf8"), /Redirect href="\/settings\/appearance"/);
  assert.equal(allowsRoute(owner, "settings/appearance"), true);
});

test("every control from before Face is still here, or retired for a reason", () => {
  // A row that only led to a page is still here while Settings lists that page.
  const now = new Set([...Object.values(controlsNow()).flat(), ...rows().map((row) => row.title)]);
  const names = new Set(Object.values(before.controls).flat());
  for (const [was, is] of Object.entries(RENAMED_CONTROLS)) if (names.has(was)) assert.ok(now.has(is) && !now.has(was), was + " is " + is + " now");
  for (const { to, file } of Object.values(BUTTONS_NOW)) assert.ok(readFileSync(here("src/features/settings/" + file), "utf8").includes('"' + to + '"'), to + " is in " + file);
  const missing = [...names].filter((title) => !now.has(title) && !RENAMED_CONTROLS[title] && !BUTTONS_NOW[title]);
  assert.deepEqual(missing.sort(), Object.keys(RETIRED.controls).sort());
  const appearance = readFileSync(here("src/features/settings/Appearance.tsx"), "utf8");
  for (const words of ["StartScreenSetting", "Name tag", "settings/tabs"]) assert.ok(!appearance.includes(words), words);
});

test("search finds every setting that is left, and names it", () => {
  const all = directory(owner);
  const indexed = new Set(Object.values(CONTROLS).flat());
  const titles = new Set(rows().map((row) => row.title));
  const now = controlsNow();
  const missing = Object.entries(now).flatMap(([file, names]) => names.filter((name) => !indexed.has(name) && !titles.has(name) && !NOT_SETTINGS[file]?.includes(name)).map((name) => file + ": " + name));
  assert.deepEqual(missing, [], "each is a setting to add to controls.ts, or a row for NOT_SETTINGS");
  for (const [file, names] of Object.entries(NOT_SETTINGS)) for (const name of names) assert.ok(now[file]?.includes(name), name + " is no longer in " + file);
  for (const [key, names] of Object.entries(CONTROLS)) for (const name of names) {
    assert.ok(settingsResults(all, name)[0]?.rows.some((row) => row.key === key), name + " finds " + key);
    assert.ok(controlFor(controlsOn(key, owner), name));
  }
  assert.equal(settingsResults(all, "haptics")[0].rows[0].title, "Haptics");
  for (const words of [...Object.keys(RETIRED.controls), "start screen", "tab bar"])
    for (const row of settingsResults(all, words).flatMap((group) => group.rows)) {
      // A page may still hold each word somewhere ("Restart" and "Control screen"), but nothing on it goes by the old name.
      assert.ok(!row.title.toLowerCase().includes(words.toLowerCase()) && !controlFor(row.controls, words), words + " still finds a setting on " + row.key);
    }
});

test("search never names a setting the person can't see on that page", () => {
  const found = (access: typeof owner, words: string) => settingsResults(directory(access), words).flatMap((group) => group.rows).filter((row) => row.subtitle?.endsWith(" · " + words)).map((row) => row.key);
  const member = { ...owner, owner: false, manage: false };
  for (const [key, name] of [["notifications", "Goal Briefing Letters"], ["location", "Home time zone"], ["computers", "Remove gadget…"], ["computers", "Pair a new device"]]) {
    assert.ok(found(owner, name).includes(key), "the owner is shown " + name);
    assert.ok(!found(member, name).includes(key), "a member isn't shown " + name);
  }
  // A page a member can open may match by its own words. These it doesn't hold at all.
  for (const words of ["Goal Briefing Letters", "Remove gadget…"]) assert.deepEqual(settingsResults(directory(member), words), [], words);
  assert.ok(found(member, "Show previews").includes("notifications"), "a member still finds what they do see");
  // Voice is the owner's page, so a member's own switch is on Chat and an owner's is on Voice.
  assert.deepEqual([found(owner, "Read replies aloud"), found(member, "Read replies aloud")], [["voice"], ["chat"]]);
  const phone = (ios: boolean) => controlsOn("notifications", { owner: true, ios }).includes("Live Activities");
  assert.deepEqual([phone(true), phone(false)], [true, false]);
});

test("the Marketplace's list is part of Settings", () => {
  assert.equal(settingsResults(directory(owner), "marketplace")[0].rows[0].href, "/market/added");
});

test("the choice that asks nothing has one name and says what it covers, the same on both apps", () => {
  const phone = /value: "all", title: "([^"]+)", subtitle: "([^"]+)"/.exec(readFileSync(here("src/features/settings/Approvals.tsx"), "utf8"));
  const desktop = readFileSync(here("../desktop/src/Preferences.tsx"), "utf8");
  assert.equal(phone?.[1], "Approve all", "as the FAQ and the bots call it");
  assert.ok(desktop.includes('<option value="all">' + phone?.[1] + "</option>"));
  assert.ok(desktop.includes('  all: "' + phone?.[2] + '",'));
  for (const covered of ["commands", "files", "messages", "scripts", "flows", "plugins"]) assert.match(phone![2]!, new RegExp(covered));
});
