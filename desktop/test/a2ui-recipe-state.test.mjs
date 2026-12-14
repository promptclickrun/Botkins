import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveLocalRecipe } from "../desktop/a2ui-recipes.mjs";
import {
  applyBotA2uiMessages, applyBotA2uiRecipe, handleChatA2uiAction, handleChatA2uiPatchData,
} from "../desktop/a2ui-host.mjs";

function fixture(t, allowMembers = false) {
  const dir = mkdtempSync(join(tmpdir(), "studio-view-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bot = { id: "bot" };
  const chat = { id: "chat", botId: bot.id, messages: [] };
  const run = { chatId: chat.id };
  const turns = [];
  const ws = {
    dir, state: { runs: [run] }, chat: () => chat, save() {}, memberAuthor: (id) => ({ id }),
    submit: (...args) => turns.push(args),
  };
  const envelope = {
    format: "botkins.a2ui-recipe", schemaVersion: 1, protocolVersion: "1.0", minCatalogVersion: 3,
    id: "local/test-view", version: "1.0.0", author: { id: "local", name: "You" },
    title: "View test", description: "Test a conditional button and state patches.", tags: ["test"],
    dataSchema: { type: "object", required: ["show"], additionalProperties: false, properties: { show: { type: "boolean" } } },
    sampleData: { show: true },
    components: [
      { id: "root", component: "Column", children: ["title", "go", "back"] },
      { id: "title", component: "Text", text: "Ready" },
      { id: "go", component: "Button", child: "label", action: { event: { name: "start" } } },
      { id: "label", component: "Text", text: "Start" },
      { id: "back", component: "Button", child: "undo", action: { event: { name: "reset" } } },
      { id: "undo", component: "Text", text: "Reset" },
    ],
    studio: {
      conditions: [{ component: "go", path: "/show", op: "truthy" }],
      states: [
        { id: "active", label: "Active", patch: { title: { text: "Running" }, label: { text: "Restart" } } },
        { id: "idle", label: "Idle", patch: { title: { text: "Stopped" } } },
      ],
      transitions: [{ source: "go", event: "start", to: "active" }, { source: "back", event: "reset", to: "idle" }],
    },
  };
  saveLocalRecipe(ws, { envelope });
  const surfaceId = "view";
  const render = (show) => applyBotA2uiRecipe(ws, bot, chat, run, {
    recipe: envelope.id, surfaceId, dataModel: { show }, allowMembers,
  });
  const { recipe } = render(false);
  chat.messages.push({ a2uiSurfaces: JSON.parse(JSON.stringify(run.a2uiSurfaces)) });
  delete run.a2uiSurfaces;
  const surface = () => chat.messages[0].a2uiSurfaces[0];
  const component = (id) => surface().components.find((c) => c.id === id);
  const patch = (value, actor) => handleChatA2uiPatchData(ws, chat.id, { surfaceId, path: "/show", value }, actor);
  const action = (fields = {}, actor) => handleChatA2uiAction(ws, chat.id, {
    surfaceId, sourceComponentId: "go", name: "start", ...fields,
  }, actor);
  const messages = (...updates) => applyBotA2uiMessages(ws, bot, chat, run, updates.map((u) => ({ version: "1.0", ...u })));
  return { ws, chat, run, turns, recipe, envelope, surface, component, patch, action, render, messages };
}

test("Studio updates the same card across taps, live patches and recipe refreshes", (t) => {
  const { surface, component, turns, recipe, action, patch, render, run } = fixture(t);
  assert.deepEqual(component("root").children, ["title", "back"]);
  assert.equal(component("label"), undefined);
  patch(true);
  assert.equal(component("label").text, "Start");
  const result = action({ dataModel: { show: false } });
  assert.equal(result.route, "builtin");
  assert.equal(result.surface, surface());
  assert.equal(component("title").text, "Running");
  assert.equal(component("go"), undefined);
  assert.equal(turns.length, 0);
  assert.equal(run.a2uiUpdatedIds, undefined);
  render(true);
  assert.equal(action().idempotent, true);
  assert.equal(component("label").text, "Restart");
  assert.equal(render(false).mode, "updateDataModel");
  assert.equal(component("go"), undefined);
  assert.equal(component("title").text, "Running");
  assert.deepEqual(run.a2uiUpdatedIds, ["view"]);
  patch(true);
  action({ sourceComponentId: "back", name: "reset" });
  assert.equal(component("title").text, "Stopped");
  assert.equal(component("label").text, "Start");
  assert.deepEqual(surface().recipe, { ...recipe, stateId: "idle" });
  assert.equal(surface().state, undefined);
  assert.equal(surface().surfaceId, "view");
});

test("a later native tap can revisit a state with the same button ID, but a retry cannot", (t) => {
  const { action, component, patch, turns } = fixture(t);
  patch(true);
  const tap = { actionId: "view:go:start:0", timestamp: "2026-01-01T00:00:01.000Z" };
  action(tap);
  action({ sourceComponentId: "back", name: "reset" });
  assert.equal(action(tap).idempotent, true);
  assert.equal(component("title").text, "Stopped");
  action({ ...tap, timestamp: "2026-01-01T00:00:03.000Z" });
  assert.equal(component("title").text, "Running");
  assert.equal(turns.length, 0);
});

test("only visible, declared, authorized events can change a Studio view", (t) => {
  const { action, patch, turns, surface, messages } = fixture(t);
  assert.throws(() => action({ dataModel: { show: true } }), /visible|not available/);
  assert.throws(() => patch(true, "member:a"), /owner/);
  patch(true);
  const before = structuredClone(surface());
  assert.throws(() => action({}, "member:a"), /owner/);
  assert.throws(() => action({ sourceComponentId: "back" }), /declares|not available/);
  for (const name of ["dispatch", "dismiss", "goal_letter_mark_read", "trigger", "payment_review"]) {
    assert.throws(() => action({ name }), /host actions|declares|trusted Link|not available/);
  }
  assert.throws(() => patch("true"), /Invalid data/);
  assert.throws(() => action({ dataModel: { show: true, workflow: {} } }), /Invalid data/);
  assert.throws(() => messages({ updateComponents: { surfaceId: "view", components: [
    { id: "title", component: "Text", text: "Override" },
  ] } }), /pinned|Update a recipe card/);
  assert.deepEqual(surface(), before);
  assert.equal(turns.length, 0);
});

test("member opt-in allows local transitions and a new draft cannot change the pinned view", (t) => {
  const { ws, envelope, recipe, surface, patch, action, turns } = fixture(t, true);
  patch(true, "member:a");
  action({}, "member:a");
  assert.equal(turns.length, 0);
  const before = structuredClone(surface());
  const updated = structuredClone(envelope);
  updated.studio.states[1].patch.title.text = "Replacement";
  saveLocalRecipe(ws, { envelope: updated, ifMatch: recipe.sha256 });
  patch(false);
  action({ sourceComponentId: "back", name: "reset" });
  assert.equal(turns.length, 0);
  assert.equal(surface().recipe.sha256, before.recipe.sha256);
  assert.equal(surface().components.find(c=>c.id==="title").text, "Stopped");
});
