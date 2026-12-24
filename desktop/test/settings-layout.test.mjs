// Desktop Settings: the sidebar, nested pages, search and older links.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHILDREN, GROUPS, SECTION_TEXT, botViewFor, searchPages, pageAbove, pageMatches, parentOf, sectionFor, quietRanges } from "../src/settingsLayout.ts";
import { activityRows, activityWhen, detailForView } from "../src/botPageModel.ts";

const all = GROUPS.flatMap((g) => g.ids);
const pages = (id) => [id, ...(CHILDREN[id] ?? []).flatMap(pages)];

test("the sidebar groups permissions and keeps runtime under Advanced", () => {
  assert.deepEqual(GROUPS.map((g) => g.title).filter(Boolean), ["Intelligence", "You", "Bots and people", "System"]);
  assert.ok(!all.includes("bots"), "bots are set up on their own page");
  assert.deepEqual(CHILDREN.permissions, ["approvals", "access", "device", "credentials"]);
  for (const id of ["harness", "images", "node"]) assert.equal(parentOf(id), "advanced");
  assert.ok(!CHILDREN.this.includes("node"), "the node host moved to Advanced");
  assert.equal(SECTION_TEXT.permissions.label, "Permissions");
  assert.ok(!Object.values(SECTION_TEXT).some((s) => /\bRules\b/.test(s.label)), "Safety, never Rules");
});

test("Computers is still found, and opened, by its old name", () => {
  assert.equal(SECTION_TEXT.computers.label, "Computers");
  assert.equal(sectionFor("All computers"), "computers");
  assert.ok(searchPages("all computers", Object.keys(SECTION_TEXT)).includes("computers"));
});

test("every page is reachable from one side-list entry", () => {
  for (const id of Object.keys(SECTION_TEXT)) {
    const entry = parentOf(id);
    assert.ok(all.includes(entry), id + " sits under " + entry + ", which is on the list");
    assert.ok(pages(entry).includes(id));
  }
  const listed = GROUPS.flatMap((g) => g.ids).flatMap(pages);
  assert.equal(listed.length, new Set(listed).size, "a page has one home");
});

test("General keeps the default models; the tools and context words are Advanced's", () => {
  for (const word of ["harness", "tool loading", "cache", "claude artifacts", "built-in browser", "deferred"]) {
    assert.ok(!pageMatches("general", word), "General no longer answers to " + word);
    assert.ok(pageMatches("harness", word), "Advanced › Tools and context answers to " + word);
  }
  assert.ok(pageMatches("general", "default model"));
});

test("the search jumps to the page each word belongs to, across every group", () => {
  const first = (q) => searchPages(q, Object.keys(SECTION_TEXT))[0];
  assert.equal(first("harness"), "harness");
  assert.equal(first("runtime"), "harness", "its earlier name still finds it");
  assert.equal(first("cache"), "storage", "Clear cache comes first, under This computer");
  assert.equal(first("prompt cache"), "harness");
  assert.ok(pageMatches("harness", "cache"), "Advanced also answers to cache");
  assert.equal(first("node"), "node");
  assert.equal(first("kill switch"), "node");
  assert.equal(first("mcp"), "mcp");
  assert.equal(first("vault"), "credentials");
  assert.equal(first("advanced"), "advanced");
  assert.equal(first(" HOURS quiet "), "quiet");
  assert.equal(first("backup"), "defaults");
  assert.equal(first("Plans & limits"), "limits");
  assert.equal(first("Decision model"), "decision");
  assert.equal(first("Model pool"), "pool");
  assert.equal(pageAbove("pool"), "router");
  assert.equal(parentOf("pool"), "general");
  assert.equal(sectionFor("Model pool"), "pool");
  assert.equal(sectionFor("All defaults"), "defaults", "its earlier name still opens it");
  assert.equal(sectionFor("Chats & approvals"), "approvals");
  assert.equal(first("approval level"), "approvals");
  assert.deepEqual(searchPages("Decision model", ["overview"]), []);
  assert.equal(first("thinking style"), "sliders");
  assert.deepEqual([first("dock"), parentOf("dock")], ["dock", "appearance"]);
  assert.equal(first("nothing like this"), undefined);
  assert.deepEqual(searchPages("vault", ["overview", "permissions"]), []);
  assert.deepEqual(searchPages("cache", ["harness", "storage"]), ["storage", "harness"]);
});

test("quiet schedule follows the host's half-open interval, including midnight", () => {
  assert.deepEqual(quietRanges("22:15", "07:20"), [[0, 440], [1335, 1440]]);
  assert.deepEqual(quietRanges("08:00", "12:30"), [[480, 750]]);
  assert.deepEqual(quietRanges("07:00", "07:00"), []);
});

test("older tab names still land: bot views open the bot page, the rest their page", () => {
  for (const [tab, view] of [["Capabilities", "capabilities"], ["Bot", "model"], ["Bots & capabilities", "model"], ["Memory", "memory"], ["Tools", "tools"], ["Apps & Skills", "capabilities"]])
    assert.equal(botViewFor(tab), view, tab);
  assert.equal(botViewFor("General"), undefined);
  assert.equal(sectionFor("Node host"), "node");
  for (const name of ["Harness", "Runtime", "Tools and context"]) assert.equal(sectionFor(name), "harness", name);
  assert.equal(sectionFor("Claude artifacts"), "harness");
  assert.equal(sectionFor("Credentials"), "credentials");
  assert.equal(sectionFor("Access"), "access");
  assert.equal(sectionFor("Account"), "account");
  assert.equal(sectionFor("General"), "general");
  assert.equal(sectionFor("no such tab"), "general");
});

test("Settings.tsx draws no Bots section and no Tools and context in General", () => {
  const src = readFileSync(new URL("../src/Settings.tsx", import.meta.url), "utf8");
  assert.ok(!src.includes('section === "bots"'));
  const general = src.slice(src.indexOf('{section === "general" && ('), src.indexOf('{section === "harness" && ('));
  assert.ok(!general.includes("<ToolsAndContextSettings"), "it is drawn under Advanced");
  assert.ok(!general.includes("<ClaudeArtifactsSettings"));
});

test("an older Settings view opens its row of Edit bot", () => {
  assert.equal(detailForView("capabilities"), "apps");
  assert.equal(detailForView("tools"), "tools");
  assert.equal(detailForView(undefined), undefined);
});

test("the bot page's Activity: under way, then upcoming routines, then finished work", () => {
  const now = 1_800_000_000_000;
  const chats = [
    { id: "c1", botId: "b", title: "Plan", schedules: [{ id: 1, name: "Morning brief", routine: true, nextAt: now + 3_600_000 }, { id: 2, name: "Paused", routine: true, enabled: false, nextAt: now + 60_000 }] },
    { id: "c2", botId: "other", title: "Not mine" },
    { id: "c3", botId: "x", botIds: ["x", "b"], title: "Group" },
  ];
  const runs = [
    { id: "r1", chatId: "c1", title: "Old", time: now - 7_200_000, status: "Completed" },
    { id: "r2", chatId: "c1", title: "Now", time: now - 1_000, status: "Working" },
    { id: "r3", chatId: "c2", title: "Other bot", time: now, status: "Working" },
    { id: "r4", chatId: "c3", title: "Broke", time: now - 60_000, status: "Failed" },
  ];
  const rows = activityRows("b", chats, runs, now);
  assert.deepEqual(rows.map((r) => [r.kind, r.title]), [["working", "Now"], ["upcoming", "Morning brief"], ["failed", "Broke"], ["done", "Old"]]);
  assert.equal(activityWhen(now - 5 * 60_000, now), "5m ago");
  assert.equal(activityWhen(now + 2 * 3_600_000, now), "in 2h");
  assert.equal(activityWhen(now, now), "now");
});
