import assert from "node:assert/strict";
import test from "node:test";
import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as desktop from "../desktop/link/a2ui.mjs";
import * as phone from "../../mobile/link-host/a2ui.mjs";
import { buildGoalLetterA2UIMessages } from "../desktop/goal-workspaces.mjs";
import { validateRecipe } from "../desktop/link/a2ui-recipe.mjs";

const surfaceId = "flight-status:12/18";
const schema = JSON.parse(readFileSync(new URL("./fixtures/a2ui-v1_0/common_types.json", import.meta.url)));
const upstream = new RegExp(schema.$defs.ComponentId.pattern, "u");
const text = id => ({ id, component: "Text", text: "A" });
const create = components => ({ version: "1.0", createSurface: { surfaceId, components } });
const update = components => ({ version: "1.0", updateComponents: { surfaceId, components } });
const column = (...children) => ({ id: "root", component: "Column", children });

for (const [client, api] of [["desktop", desktop], ["iOS/Android", phone]]) {
  test(`${client}: ComponentId uses XID, without trimming, coercion or normalization`, () => {
    const ids = ["_", "_2", "café", "cafe\u0301", "予約2", "𝒜", "x·y", "a".repeat(128)];
    const components = [column(...ids), ...ids.map(text)];
    const surface = api.applyA2uiMessages([], [create(components)]).surfaces.get(surfaceId);
    assert.deepEqual(surface.components, components);
    for (const id of ["bad-id", "1x", "a.b", "a:b", " x", "x\n", "💡", "\u0301x", "\u037ax", "a".repeat(129), 5, ""]) {
      assert.throws(() => api.validateA2uiMessage(create([text(id)])), /components\[0\]\.id/);
      assert.throws(() => api.validateA2uiMessage(update([text(id)])), /components\[0\]\.id/);
    }
    assert.throws(() => api.validateA2uiMessage(create([column("bad-id"), text("bad-id")])), /components\[1\]\.id.*UAX/);
    assert.equal(api.validateSurfaceTree({ components: [column("a-b"), text("a-b")] }).valid, false);
  });

  test(`${client}: references are checked even before their targets arrive`, () => {
    const bad = "old-name";
    const opts = { surfaceCatalogId: api.A2UI_BOTKINS_CATALOG_ID };
    for (const c of [
      column(bad), { component: "List", children: { componentId: bad, path: "/items-1" } },
      { component: "Card", child: bad }, { component: "Tabs", tabs: [{ title: "A", child: bad }] },
      { component: "Modal", trigger: "valid", content: bad }, { component: "Modal", trigger: bad, content: "valid" },
      { component: "CardDeck", steps: [{ id: "step-one", label: "Pick", child: bad }] },
      { component: "OptionList", options: [], trigger: bad }, { component: "Collapsible", label: "More", child: bad },
    ]) assert.throws(() => api.validateA2uiComponent({ id: "root", ...c }, 0, opts), /UAX/, c.component);
    const catalogId = "https://example.org/custom.json";
    const inlineCatalogs = [{ catalogId, components: { Box: { properties: {
      heading: { $ref: "common_types.json#/$defs/ComponentId" }, tiles: { $ref: "common_types.json#/$defs/ChildList" }, content: { type: "string" },
    } } } }];
    assert.doesNotThrow(() => api.validateA2uiComponent({ id: "root", component: "Box", content: "Plain text, not a key." }, 0, { surfaceCatalogId: catalogId, inlineCatalogs }));
    for (const props of [{ heading: bad }, { tiles: [bad] }, { tiles: { componentId: bad, path: "/items" } }]) {
      assert.throws(() => api.validateA2uiComponent({ id: "root", component: "Box", ...props }, 0, { surfaceCatalogId: catalogId, inlineCatalogs }), /UAX/);
    }
    const deck = { id: "root", component: "CardDeck", steps: [{ id: "1-step", label: "Pick", child: "内容" }] };
    assert.deepEqual(api.validateA2uiComponent(deck, 0, opts), deck);
    const payload = { sourceComponentId: "旧:option-1", surfaceId, name: "choose-option" };
    assert.equal(api.validateA2uiActionPayload(payload).sourceComponentId, payload.sourceComponentId);
  });

  test(`${client}: a stored card can still address its own IDs, not mint new legacy IDs or reuse them after deletion`, () => {
    const old = { surfaceId, components: [column("a-b", "a_b"), text("a-b"), text("a_b")], dataModel: {}, ownerBotId: "owner" };
    const patch = { version: "1.0", updateDataModel: { surfaceId, path: "/old-key", value: 2 } };
    const fresh = { ...text("a-b"), text: "Changed" };
    const messages = [patch, update([column("a-b", "a_b"), fresh])];
    const after = api.applyA2uiMessages([old], messages).surfaces.get(surfaceId);
    assert.deepEqual(after.components, [old.components[0], fresh, text("a_b")]);
    assert.deepEqual(after.dataModel, { "old-key": 2 });
    assert.equal(old.components[1].text, "A");
    assert.throws(() => api.applyA2uiMessages([old], messages, { botId: "other" }), /another bot/);
    assert.throws(() => api.applyA2uiMessages([old], [update([text("new-id")])]), /UAX/);
    assert.throws(() => api.applyA2uiMessages([old], [{ version: "1.0", deleteSurface: { surfaceId } }, create([column()]), update([fresh])]), /UAX/);
  });
}

test("goal letters and every bundled recipe use conforming definitions with intact references", () => {
  const [message] = buildGoalLetterA2UIMessages({ goal: { id: "g-1", title: "Read" }, brief: { date: "2026-12-18", content: "Hello", nextStep: "Read on" } });
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const files = globSync(["desktop/desktop/a2ui-recipes/*.recipe.json", "recipes/*/*/*.recipe.json"], { cwd: root });
  assert.ok(files.length >= 20);
  const recipes = files.map(file => {
    const recipe = JSON.parse(readFileSync(root + file, "utf8"));
    assert.deepEqual(validateRecipe(recipe).errors, [], file);
    return recipe;
  });
  for (const { components } of [message.createSurface, ...recipes]) {
    for (const { id } of components) assert.match(id, upstream);
    assert.deepEqual(desktop.validateSurfaceTree({ components }).errors, []);
  }
});
