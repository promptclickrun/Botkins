// Settings' layout after the owner's cleanup (2026-12-05): the runtime plumbing is under Advanced,
// out of General; there is no Settings › Bots section (a bot is set up on its own page); permissions
// and the vault are grouped as Safety; and the search jumps to the page a word belongs to.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CHILDREN, GROUPS, SECTION_TEXT, botViewFor, pageFor, pageMatches, parentOf, sectionFor } from "../src/settingsLayout.ts";
import { activityRows, activityWhen, BOT_DETAILS, BOT_GROUPS, detailForView } from "../src/botPageModel.ts";

const all = GROUPS.flatMap((g) => g.ids);
const pages = (id) => CHILDREN[id] ?? [id];

test("the side list has Safety and Advanced, and no Bots section", () => {
  assert.deepEqual(GROUPS.map((g) => g.title).filter(Boolean), ["You", "Computers", "Bots", "Safety", "Connections"]);
  assert.ok(!all.includes("bots"), "bots are set up on their own page");
  assert.deepEqual(GROUPS.find((g) => g.title === "Safety").ids, ["access", "credentials"]);
  assert.ok(all.includes("advanced"));
  assert.deepEqual(CHILDREN.advanced, ["harness", "images", "node"], "Advanced holds the harness, image generation and the node host");
  assert.ok(!CHILDREN.this.includes("node"), "the node host moved to Advanced");
  assert.equal(SECTION_TEXT.access.label, "Permissions");
  assert.ok(!Object.values(SECTION_TEXT).some((s) => /\bRules\b/.test(s.label)), "Safety, never Rules");
});

test("every page is reachable from one side-list entry", () => {
  for (const id of Object.keys(SECTION_TEXT)) {
    // An entry with pages of its own ("This computer", "Advanced") is not a page itself.
    if (CHILDREN[id] && !CHILDREN[id].includes(id)) continue;
    const entry = parentOf(id);
    assert.ok(all.includes(entry), id + " sits under " + entry + ", which is on the list");
    assert.ok(pages(entry).includes(id));
  }
});

test("General keeps the default models; the runtime words are Advanced's", () => {
  for (const word of ["harness", "tool loading", "cache", "claude artifacts", "built-in browser", "deferred"]) {
    assert.ok(!pageMatches("general", word), "General no longer answers to " + word);
    assert.ok(pageMatches("harness", word), "Advanced › Runtime answers to " + word);
  }
  assert.ok(pageMatches("general", "default model"));
});

test("the search jumps to the page each word belongs to, across every group", () => {
  const first = (q) => GROUPS.flatMap((g) => g.ids).map((id) => pageFor(id, q)).find(Boolean);
  assert.equal(first("harness"), "harness");
  assert.equal(first("cache"), "storage", "Clear cache comes first, under This computer");
  assert.equal(first("prompt cache"), "harness");
  assert.ok(pageMatches("harness", "cache"), "Advanced also answers to cache");
  assert.equal(first("node"), "node");
  assert.equal(first("kill switch"), "node");
  assert.equal(first("mcp"), "mcp");
  assert.equal(first("vault"), "credentials");
  assert.equal(pageFor("advanced", "advanced"), "harness", "the entry's own name opens its first page");
  assert.equal(pageFor("tools", "nothing like this"), undefined);
});

test("older tab names still land: bot views open the bot page, the rest their page", () => {
  for (const [tab, view] of [["Capabilities", "capabilities"], ["Bot", "model"], ["Bots & capabilities", "model"], ["Memory", "memory"], ["Tools", "tools"], ["Apps & Skills", "capabilities"]])
    assert.equal(botViewFor(tab), view, tab);
  assert.equal(botViewFor("General"), undefined);
  assert.equal(sectionFor("Node host"), "node");
  assert.equal(sectionFor("Harness"), "harness");
  assert.equal(sectionFor("Claude artifacts"), "harness");
  assert.equal(sectionFor("Credentials"), "credentials");
  assert.equal(sectionFor("Access"), "access");
  assert.equal(sectionFor("Account"), "account");
  assert.equal(sectionFor("General"), "general");
  assert.equal(sectionFor("no such tab"), "general");
});

test("Settings.tsx draws no Bots section and no harness in General", () => {
  const src = readFileSync(new URL("../src/Settings.tsx", import.meta.url), "utf8");
  assert.ok(!src.includes('section === "bots"'));
  const general = src.slice(src.indexOf('{section === "general" && ('), src.indexOf('{section === "harness" && ('));
  assert.ok(!general.includes("<HarnessSettings"), "the harness is drawn under Advanced");
  assert.ok(!general.includes("<ClaudeArtifactsSettings"));
});

test("the bot page's groups use the owner's words", () => {
  assert.deepEqual([...BOT_GROUPS], ["Brain", "Knowledge", "Actions", "Safety", "Advanced"]);
  assert.equal(BOT_DETAILS.apps, "Actions", "Apps & Skills is one row under Actions");
  assert.equal(BOT_DETAILS.tools, "Advanced", "Tool loading is under Advanced");
  assert.equal(BOT_DETAILS.memory, "Knowledge");
  assert.equal(BOT_DETAILS.access, "Safety");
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
