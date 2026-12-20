// Settings › Hooks' plain logic (src/hooksModel.ts): the starters, the draft, what Save sends and when
// the page warns that a command will run. Market › Hooks' badge and its place in the Market tabs.
import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  commandChanged,
  draftDirty,
  draftFromHook,
  draftProblem,
  HOOK_STARTERS,
  hookInput,
  hookPatch,
  newDraft,
  openHookNext,
  runTrigger,
  takeHookToOpen,
} from "../src/hooksModel.ts";
import { HOOK_EVENT_INFO, hookDraftProblem } from "../src/shared/hooks.ts";
import { isMoreMarketView, marketCategories, resolveMarketView } from "../src/marketLogic.ts";
import { CHILDREN, parentOf, searchPages, SECTION_TEXT, sectionFor } from "../src/settingsLayout.ts";

const hook = {
  id: "hook_1", name: "Format TypeScript after edits", event: "postToolUse", command: "npx prettier --write x",
  conditions: { tools: ["edit", "write"], files: ["*.ts"] }, bots: "all", timeoutSec: 10, enabled: true,
  revision: "r1", created: 1, updated: 1, runCount: 0,
};

test("every starter is a hook the host would save, on an event it knows", () => {
  assert.equal(HOOK_STARTERS.length, 3);
  for (const starter of HOOK_STARTERS) {
    const draft = newDraft(starter);
    assert.equal(draftProblem(draft), null, starter.name);
    assert.ok(HOOK_EVENT_INFO.some((info) => info.id === starter.event), starter.event);
    assert.ok(hookInput(draft).command.length <= 4000);
  }
  assert.deepEqual(HOOK_STARTERS.map((s) => s.event), ["postToolUse", "preToolUse", "agentStop"]);
});

test("the starters' commands do what they say on a sample event", () => {
  // As the host runs a hook: the event on standard input, in a folder of its own, PATH kept.
  const dir = mkdtempSync(join(tmpdir(), "hook-starter-"));
  const run = (command, input) => {
    const out = spawnSync("sh", ["-c", command], { cwd: dir, input: JSON.stringify(input), encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    return out.stdout;
  };
  try {
    const [format, block, tests] = HOOK_STARTERS;
    const fixture = JSON.parse(readFileSync(new URL("./fixtures/hook-marketplace/hooks/format-typescript.json", import.meta.url), "utf8"));
    assert.equal(format.command, fixture.command, "the formatter is the Marketplace example");
    assert.deepEqual([format.tools, format.files], [fixture.conditions.tools, fixture.conditions.files]);
    assert.equal(run(format.command, { toolName: "edit", toolArgs: {} }), "", "no file, nothing runs");
    assert.deepEqual([block.tools, block.files], [undefined, [".env", ".env.*"]]);
    assert.equal(JSON.parse(run(block.command, {})).permissionDecision, "deny");
    // No package.json here, so npm test fails and the bot is sent back; a passing suite prints nothing.
    assert.equal(JSON.parse(run(tests.command, {})).decision, "block");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ scripts: { test: "exit 0" } }));
    assert.equal(run(tests.command, {}), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a draft keeps conditions only for tool events and asks for bots", () => {
  const draft = { ...newDraft(), name: "Note", command: "echo hi", event: "agentStop", tools: "edit", files: "" };
  assert.equal(draftProblem(draft), "Tool and file conditions only apply to tool events.");
  assert.equal(hookInput({ ...draft, tools: "" }).conditions, null);
  assert.equal(draftProblem({ ...draft, tools: "", bots: null }), "Choose at least one bot, or all bots.");
  assert.equal(draftProblem({ ...draft, tools: "", timeoutSec: Number.NaN }), "The time limit is 0.25 to 30 seconds.");
  const tool = { ...draft, event: "postToolUse", tools: "edit, write, edit", files: "\n*.ts\n" };
  assert.deepEqual(hookInput(tool).conditions, { tools: ["edit", "write"], files: ["*.ts"] });
  assert.equal(hookInput({ ...tool, description: "  " }).description, null);
  assert.equal(hookDraftProblem({ ...tool, bots: [] }), "Choose at least one bot, or all bots.");
});

test("Save sends only what changed, and nothing for an untouched hook", () => {
  const draft = draftFromHook(hook);
  assert.deepEqual(hookPatch(hook, draft), {});
  assert.equal(draftDirty(hook, draft, draft), false);
  assert.deepEqual(hookPatch(hook, { ...draft, files: "*.ts, *.tsx" }), { conditions: { tools: ["edit", "write"], files: ["*.ts", "*.tsx"] } });
  assert.deepEqual(hookPatch(hook, { ...draft, bots: ["b2", "b1"] }), { bots: ["b2", "b1"] });
  assert.deepEqual(hookPatch({ ...hook, bots: ["b1", "b2"] }, { ...draft, bots: ["b2", "b1"] }), {}, "the same bots in another order");
  assert.deepEqual(hookPatch(hook, { ...draft, event: "agentStop", tools: "edit" }), { event: "agentStop", conditions: null });
  assert.deepEqual(hookPatch(hook, { ...draft, enabled: false, timeoutSec: 2 }), { timeoutSec: 2, enabled: false });
  assert.equal(draftDirty(hook, { ...draft, name: "Other" }, draft), true);
});

test("the page warns when saving would run a new command", () => {
  const draft = draftFromHook(hook);
  assert.equal(commandChanged(hook, draft), false);
  assert.equal(commandChanged(hook, { ...draft, command: "rm -rf build" }), true);
  assert.equal(commandChanged(undefined, newDraft()), false, "nothing typed yet");
  assert.equal(commandChanged(undefined, newDraft(HOOK_STARTERS[0])), true);
  assert.equal(runTrigger("test"), "Test");
  assert.equal(runTrigger("event"), "Chat");
});

test("Open in Hooks hands the installed hook to the page once", () => {
  openHookNext("hook_9");
  assert.equal(takeHookToOpen(), "hook_9");
  assert.equal(takeHookToOpen(), undefined);
});

test("Hooks sits beside Skills under Apps & skills and answers to its words", () => {
  assert.deepEqual(CHILDREN.tools, ["channels", "github", "mcp", "skills", "hooks", "marketplace"]);
  assert.equal(parentOf("hooks"), "tools");
  assert.equal(SECTION_TEXT.hooks.label, "Hooks");
  assert.equal(sectionFor("Hooks"), "hooks");
  assert.equal(searchPages("prettier", Object.keys(SECTION_TEXT))[0], "hooks");
  assert.equal(searchPages("hooks", ["skills", "hooks", "channels"])[0], "hooks");
});

test("Market lists Hooks under More for the owner only, and remembers it", () => {
  const owner = marketCategories({ includeDiscover: true, canReadSkills: true, recipesAllowed: true, hooksAllowed: true });
  assert.deepEqual(owner.more.map((item) => item.value), ["plugins", "hooks", "recipes", "pi"]);
  const member = marketCategories({ includeDiscover: true, canReadSkills: true, recipesAllowed: true });
  assert.ok(!member.more.some((item) => item.value === "hooks"));
  assert.equal(isMoreMarketView("hooks"), true);
  assert.equal(resolveMarketView("hooks", true), "hooks");
});
