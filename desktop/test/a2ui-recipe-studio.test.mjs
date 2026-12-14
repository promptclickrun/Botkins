import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalRecipeJson, expandRecipeToA2uiMessages, isSafePublicHttpsUrl,
  recipeStudioTransition, resolveRecipeStudio, validateRecipe,
} from "../desktop/link/a2ui-recipe.mjs";
import { validateSurfaceTree } from "../desktop/link/a2ui.mjs";

function draft() {
  return {
    format: "botkins.a2ui-recipe", schemaVersion: 1, protocolVersion: "1.0",
    version: "1.0.0", id: "local/parcel", minCatalogVersion: 3, author: { id: "local", name: "You" },
    title: "Parcel", description: "Parcel delivery", tags: [],
    dataSchema: { type: "object", properties: { show: { type: "boolean" } }, required: ["show"] },
    sampleData: { show: false },
    components: [
      { id: "root", component: "Column", children: ["status", "submit", "details"] },
      { id: "status", component: "Text", text: "Waiting" },
      { id: "submit", component: "Button", labelTemplate: "Receive", action: { event: { name: "receive", context: { shown: { "@path": "/show" } } } } },
      { id: "details", component: "Card", child: "info" },
      { id: "info", component: "Text", text: "Arriving Friday" },
    ],
    studio: {
      states: [{ id: "done", label: "Received", patch: { status: { text: "Delivered", variant: "h3" } } }],
      transitions: [{ source: "submit", event: "receive", to: "done" }],
      conditions: [{ component: "info", path: "/show", op: "truthy" }],
    },
  };
}

test("Studio round-trips, matches declared actions and renders from the original recipe", () => {
  const r = draft();
  const saved = canonicalRecipeJson(r);
  const check = validateRecipe(saved);
  assert.deepEqual(check.errors, []);
  assert.deepEqual(check.recipe, r);
  assert.equal(recipeStudioTransition(r, "status", "receive"), null);
  assert.equal(recipeStudioTransition(r, "submit", "other"), null);
  const stateId = recipeStudioTransition(r, "submit", "receive");
  assert.equal(stateId, "done");
  const resolved = resolveRecipeStudio(r, r.sampleData, stateId);
  assert.deepEqual(resolved[0].children, ["status", "submit"]);
  assert.equal(resolved.length, 3);
  assert.equal(resolved[1].text, "Delivered");
  const { messages } = expandRecipeToA2uiMessages(r, r.sampleData, { surfaceId: "parcel", stateId });
  assert.deepEqual(messages[1].updateComponents.components, resolved);
  assert.equal(messages[0].createSurface.sendDataModel, undefined);
  assert.deepEqual(resolveRecipeStudio(r, { show: true }), r.components);
  assert.equal(canonicalRecipeJson(r), saved);
  assert.throws(() => resolveRecipeStudio(r, {}, stateId), /show/);
  assert.throws(() => resolveRecipeStudio(r, r.sampleData, "missing"), /state/);
  delete r.studio;
  assert.deepEqual(validateRecipe(r).recipe, r);
  assert.deepEqual(expandRecipeToA2uiMessages(r, r.sampleData, { surfaceId: "ordinary" }).messages[1].updateComponents.components, r.components);
});

test("conditions combine, preserve shared children and remove all hidden references", () => {
  const r = draft();
  r.components[0].children.push("tabs", "rows", "modal", "deck");
  r.components.push(
    { id: "tabs", component: "Tabs", tabs: [{ title: "Hidden", child: "info" }, { title: "Visible", child: "status" }] },
    { id: "rows", component: "List", children: { componentId: "info", path: "/items" } },
    { id: "modal", component: "Modal", trigger: "status", content: "info" },
    { id: "deck", component: "CardDeck", activeIndex: 1, steps: [{ id: "a", label: "A", child: "info" }, { id: "b", label: "B", child: "status" }] },
  );
  r.studio.conditions.push({ component: "info", path: "/a~1b", op: "equals", value: 0 }, { component: "info", path: "/flag", op: "present" });
  const data = { show: true, "a/b": 0, flag: false };
  assert.deepEqual(resolveRecipeStudio(r, data), r.components);
  for (const model of [{ ...data, show: false }, { ...data, "a/b": "0" }, { show: true, "a/b": 0 }]) {
    const components = resolveRecipeStudio(r, model);
    assert.deepEqual(components.map(c => c.id), ["root", "status", "submit", "tabs", "rows", "deck"]);
    assert.deepEqual(components[3].tabs, [{ title: "Visible", child: "status" }]);
    assert.deepEqual(components[4].children, []);
    assert.equal(components[5].activeIndex, 0);
    assert.deepEqual(validateSurfaceTree({ components }).errors, []);
  }
});

test("reject invalid references, events, pointers, object values and non-display patches before rendering", () => {
  for (const mutate of [
    r => r.studio.states.push(r.studio.states[0]),
    r => r.studio.transitions.push(r.studio.transitions[0]),
    r => r.studio.transitions[0].source = "status",
    r => r.studio.transitions[0].to = "other",
    r => r.studio.transitions[0].event = "other",
    r => r.studio.conditions[0].component = "root",
    r => r.studio.conditions[0].path = "/__proto__/x",
    r => r.studio.conditions[0].path = "/invalid~2",
    r => r.studio.conditions[0].op = "equals",
    r => r.studio.conditions[0].value = {},
    r => r.studio.transitions[0].workflow = "secret",
    r => r.studio.states[0].patch.unknown = {},
    r => r.studio.states[0].patch.submit = { action: { event: { name: "approve" } } },
    r => r.studio.states[0].patch.root = { children: [] },
    r => r.studio.states[0].patch.status = { variant: "invalid" },
    r => r.studio.states[0].patch.status = { text: { "@call": "openUrl" } },
    r => r.studio.states[0].patch.status = { text: "<script>" },
    r => r.studio.states[0].patch.status = { url: "https://example.com" },
    r => r.studio.states[0].patch.status = Object.create({ text: "inherited" }),
    r => r.studio.states[0].patch.status = JSON.parse('{"__proto__":{}}'),
    r => r.studio.states[0].patch.status = { get text() { throw Error("getter must not run"); } },
    r => r.studio.conditions.push(r),
    r => r.studio.conditions[0].value = Infinity,
    ...["dispatch", "dismiss", "run_workflow", "Receive", "receive now"].map(name => r => {
      r.components[2].action.event.name = r.studio.transitions[0].event = name;
    }),
  ]) {
    const r = draft();
    mutate(r);
    assert.equal(validateRecipe(r).valid, false, String(mutate));
    assert.throws(() => resolveRecipeStudio(r, r.sampleData), /Invalid recipe/);
  }
});

test("nested static actions use the same event and URL checks as buttons", () => {
  const r = draft();
  const item = { label: "Receive", action: r.components[2].action };
  r.components[2] = { id: "submit", component: "TriageList", items: [{ id: "parcel", actions: [item] }] };
  assert.deepEqual(validateRecipe(r).errors, []);
  item.action.event.name = r.studio.transitions[0].event = "dispatch";
  assert.equal(validateRecipe(r).valid, false);
  r.studio.transitions = [];
  item.action = { functionCall: { "@call": "openUrl", args: { url: "https://example.org/" } } };
  assert.deepEqual(validateRecipe(r).errors, []);
  item.action.functionCall.args.url = "https://localhost";
  assert.equal(validateRecipe(r).valid, false);
});

test("a state cannot replace an input value, and hidden actions still require public URLs", () => {
  const r = draft();
  r.components[4] = { id: "info", component: "CheckBox", label: "Show", value: { "@path": "/show" } };
  r.studio.states[0].patch.info = { value: "false" };
  assert.equal(validateRecipe(r).valid, false);
  delete r.studio.states[0].patch.info;
  r.components[4] = { id: "info", component: "ApprovalCard", title: "Parcel", approveAction: { functionCall: { "@call": "openUrl", args: { url: { "@path": "/target" } } } } };
  r.sampleData.target = "https://example.org";
  assert.deepEqual(validateRecipe(r).errors, []);
  for (const target of ["https://user@example.org", "https://localhost..", "https://127.1/", "https:example.org", "botkins://space/test"]) {
    assert.equal(isSafePublicHttpsUrl(target), false);
    assert.throws(() => resolveRecipeStudio(r, { show: false, target }), /public HTTPS/);
  }
});
