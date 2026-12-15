// What every request of a new chat on the Botkins harness starts with, held to a budget.
//
// A chat's first request carries the harness's prompt, the bot's instructions and the definitions
// of the tools that are always loaded, and every later request of the chat carries them again. So
// a line added to a tool's description is paid for on every request of every chat, and it comes
// off the room a conversation has. Nothing shows that growth by itself: this test does. It
// measures a starter bot's new chat with the Botkins harness's own tool loading (extra tools found
// on demand) and fails when a figure is above test/fixtures/context-budget.json.
//
// To grow a figure on purpose, raise it in that file in the same change and say why in the pull
// request. When the text shrinks, lower the figure, so the room that was won stays won.
// (The Botkins harness's own file and shell tools, about 6,200 characters, come from the engine
// program and are not counted here; `node test/botkins-cache-audit-live.mjs` shows the whole request.)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { sessionPrompt } from "../desktop/providers/botkins/default/config.mjs";
import { PLAN_INSTRUCTIONS, updatePlanTool } from "../desktop/providers/shared/plan.mjs";
import { STABLE_BRIDGE } from "../desktop/harness/botkins-names.mjs";

const BUDGET = JSON.parse(readFileSync(new URL("./fixtures/context-budget.json", import.meta.url), "utf8"));
/** A tool as the model is told of it. */
const declared = (tool) => JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });

test("a new chat's first request stays within the context budget", async (t) => {
  const dir = tempDir(t);
  const fake = fakeClient();
  const ws = new Workspace(join(dir, "data"), fake.client, () => {});
  const copilot = ws.providers.byId.get("copilot");
  const specs = [];
  const open = copilot.openSession.bind(copilot);
  copilot.openSession = (spec) => (specs.push(spec), open(spec));
  // The Botkins harness's own loading: extra tools are found on demand (tool-defer.mjs toolLoadingFor "auto").
  ws.setPreferences({ toolLoading: "deferred" });
  await ws.send(ws.createChat("pip"), "Hello");
  const spec = specs[0];
  // Folder names differ from one computer to the next: they are no part of the measure.
  const steady = (text) => String(text ?? "").replaceAll(join(dir, "data"), "<data>").replaceAll(dir, "<dir>");
  const tools = [...spec.tools, updatePlanTool({ setPlan: async () => {} })];
  const prompt = sessionPrompt(
    { ...spec, folder: "<folder>", coding: true },
    { model: { model: "claude-opus-5-5" }, instructions: steady(spec.instructions) + "\n\n" + PLAN_INSTRUCTIONS + "\n\n" + steady(spec.context), bridgeTools: tools, toolPrefix: STABLE_BRIDGE + "_" },
  );
  const measured = {
    alwaysLoadedTools: tools.length,
    toolDefinitionChars: tools.reduce((sum, tool) => sum + declared(tool).length, 0),
    systemPromptChars: prompt.length,
  };
  const largest = tools.map((tool) => [tool.name, declared(tool).length]).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, chars]) => name + " " + chars).join(", ");
  // CONTEXT_BUDGET_PRINT=1 prints the figures, for setting the budget after a change made on purpose.
  if (process.env.CONTEXT_BUDGET_PRINT) console.log("context budget, measured: " + JSON.stringify(measured) + "; largest tool definitions: " + largest);
  for (const [figure, limit] of Object.entries(BUDGET.newChat)) {
    assert.ok(
      measured[figure] <= limit,
      figure + " is " + measured[figure] + ", over its budget of " + limit + " (test/fixtures/context-budget.json). Every request of every chat carries this. " +
        "Shorten what was added, or load the tool on demand; to grow it on purpose, raise the budget in the same change and say why. Largest tool definitions: " + largest + ".",
    );
    // A budget far above what is measured no longer guards anything.
    assert.ok(measured[figure] >= limit * 0.9, figure + " is " + measured[figure] + ", well under its budget of " + limit + ": lower the budget in test/fixtures/context-budget.json, so the room that was won stays won.");
  }
  assert.deepEqual(Object.keys(BUDGET.newChat).sort(), Object.keys(measured).sort());
});
