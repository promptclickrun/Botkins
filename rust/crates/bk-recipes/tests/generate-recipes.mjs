// Vectors for link/a2ui-recipe.mjs: the strict parser, the validator, Studio and the expander.
import { canonicalRecipeJson, expandRecipeToA2uiMessages, formatRecipeErrors, parseRecipeJsonStrict, recipeStudioTransition, resolveRecipeStudio, validateRecipe } from "../../../../desktop/desktop/link/a2ui-recipe.mjs";
import { BASES, apply, base, draft, hash, section, write } from "./lib.mjs";

const TOP = ["format", "schemaVersion", "protocolVersion", "id", "version", "author", "title", "description", "tags", "minCatalogVersion", "dataSchema", "sampleData", "components", "studio"];
const long = (n, c = "a") => c.repeat(n);

/** Changes that mean something to every recipe. */
export const GENERAL = [
  [],
  [["set", "/title", "<script>x</script>"]], [["set", "/title", long(121)]], [["set", "/title", "   "]], [["set", "/title", 5]],
  [["set", "/description", long(501)]], [["set", "/description", "see javascript:alert(1)"]], [["set", "/description", "x onclick = y"]],
  [["set", "/tags", ["a", "a"]]], [["set", "/tags", ["Bad"]]], [["set", "/tags", long(13, "t").split("").map((c, i) => `t${i}`)]], [["set", "/tags", "x"]],
  [["set", "/version", "1.0"]], [["set", "/version", "01.0.0"]], [["set", "/version", "1.2.3-beta.1+b5"]],
  [["set", "/id", "Bad/ID"]], [["set", "/id", "botkins/x"]], [["set", "/id", "a/b/c"]], [["set", "/id", 7]],
  [["set", "/author/extra", 1]], [["set", "/author/name", ""]], [["set", "/author/id", long(65)]], [["set", "/author", []]],
  [["set", "/minCatalogVersion", 0]], [["set", "/minCatalogVersion", 101]], [["set", "/minCatalogVersion", 1.5]], [["set", "/minCatalogVersion", 99]], [["set", "/minCatalogVersion", 4]],
  [["set", "/format", "x"]], [["set", "/schemaVersion", 2]], [["set", "/protocolVersion", "2.0"]], [["set", "/schemaVersion", 1.0]],
  [["set", "/unknown", true]], [["set", "/components", []]], [["set", "/components", "x"]],
  [["set", "/sampleData", []]], [["set", "/sampleData", null]], [["set", "/dataSchema", { type: "string" }]], [["set", "/dataSchema", { $ref: "#/x" }]],
  [["set", "/dataSchema/type", "weird"]], [["set", "/dataSchema/required", ["missing"]]],
  [["set", "/components/1/component", "Nope"]], [["set", "/components/1/id", "root"]], [["set", "/components/0/children", ["ghost"]]],
  [["set", "/components/0/id", "top"]], [["push", "/components", { id: "stray", component: "Text", text: "x" }]],
  [["set", "/components/1/text", "<iframe src=x>"]], [["set", "/components/1/text", { "@call": "openUrl", args: { url: "https://example.org" } }]],
  [["set", "/components/1/text", { "@call": "formatString", args: { value: "a ${/x}" } }]], [["set", "/components/1/text", { "@path": "/ghost" }]],
  [["del", "/components/1"]], [["del", "/components/0"]], [["set", "/studio", null]], [["set", "/studio", []]],
];
for (const key of TOP) GENERAL.push([["del", `/${key}`]], [["set", `/${key}`, null]]);

/** Changes for the Studio part of the draft. */
export const STUDIO = [
  [["push", "/studio/states", { id: "done", label: "Again", patch: {} }]],
  [["push", "/studio/transitions", { source: "submit", event: "receive", to: "done" }]],
  [["set", "/studio/transitions/0/source", "status"]], [["set", "/studio/transitions/0/source", "ghost"]], [["set", "/studio/transitions/0/to", "other"]], [["set", "/studio/transitions/0/event", "other"]],
  [["set", "/studio/conditions/0/component", "root"]], [["set", "/studio/conditions/0/path", "/__proto__/x"]], [["set", "/studio/conditions/0/path", "/invalid~2"]], [["set", "/studio/conditions/0/path", "/a//b"]],
  [["set", "/studio/conditions/0/path", "/x~"]], [["set", "/studio/conditions/0/path", `/${long(600)}`]], [["set", "/studio/conditions/0/path", "x"]],
  [["set", "/studio/conditions/0/op", "equals"]], [["set", "/studio/conditions/0/op", "nope"]], [["set", "/studio/conditions/0/value", {}]], [["set", "/studio/conditions/0/value", "<script>"]],
  [["set", "/studio/transitions/0/workflow", "secret"]], [["set", "/studio/states/0/patch/unknown", {}]], [["set", "/studio/states/0/patch/status/variant", "invalid"]],
  [["set", "/studio/states/0/patch/submit", { action: { event: { name: "approve" } } }]], [["set", "/studio/states/0/patch/root", { children: [] }]],
  [["set", "/studio/states/0/patch/status", { text: { "@call": "openUrl" } }]], [["set", "/studio/states/0/patch/status", { text: "<script>" }]], [["set", "/studio/states/0/patch/status", { url: "https://example.com" }]],
  [["set", "/studio/states/0/id", "bad id"]], [["set", "/studio/states/0/label", ""]], [["set", "/studio/states/0/label", "a<style>"]], [["set", "/studio/states/0/patch", []]],
  [["set", "/studio/extra", 1]], [["set", "/studio/states", {}]], [["set", "/studio/states/0", 5]], [["set", "/studio/transitions/0", []]],
  [["set", "/components/2/action/event/name", "dispatch"], ["set", "/studio/transitions/0/event", "dispatch"]],
  [["set", "/components/2/action/event/name", "run_workflow"], ["set", "/studio/transitions/0/event", "run_workflow"]],
  [["set", "/components/2/action/event/name", "Receive"], ["set", "/studio/transitions/0/event", "Receive"]],
  [["set", "/components/2/action/event/name", "receive now"], ["set", "/studio/transitions/0/event", "receive now"]],
  [["set", "/studio/conditions", [{ component: "info", path: "/show", op: "equals", value: 0 }, { component: "info", path: "/a~1b", op: "present" }]]],
  [["set", "/studio/states/0/patch/status/variant", "h1"]], [["set", "/studio/states/0/patch/status/text", 5]], [["set", "/studio/states/0/patch/status/text", null]],
];

export const TEXTS = [
  "", "{", "[1]", "null", "5", '{"a":1,"a":2}', '{"__proto__":{}}', '{"a":"\\x"}', '{"a":"\\u12"}', '{"a":"\\u12G4"}', "{} x", "nul", '{"a":1e999}', '{"a":NaN}',
  '{"a":01}', '{"a":-}', '{"a":1.}', '{"a" 1}', "{'a':1}", '{"a":"\n"}', '{"a":"\t"}', '{"a":tru}', '{"a":[1,]}', '{"a":1,}', "[".repeat(45) + "]".repeat(45),
'{"constructor":1}', '{"a":{"prototype":1}}', '\ufeff{"a":1}', '{"a":"\\ud800"}', '{"é":"\\u00e9","b":[1.5,2e2,-0]}', '  {"a" : 1 }  ', '{"1":1,"0":2,"b":3}',
];

section("recipe-validate", () => {
  const out = [];
  const run = (spec) => {
    const recipe = spec.b ? apply(base(spec.b), spec.o) : null;
    const input = spec.big ? `{"a":"${long(spec.big)}"}` : spec.raw ?? (spec.text ? JSON.stringify(recipe) : recipe);
    const options = {};
    if (spec.allowed) options.allowedPublishers = spec.allowed;
    if (spec.stored) options.stored = true;
    let result;
    try { result = validateRecipe(input, options); } catch (error) { result = { thrown: String(error?.message) }; }
    out.push({ ...spec, e: result.thrown ?? result.errors.map((e) => [e.path, e.message]), h: result.recipe ? hash(result.recipe) : null });
  };
  for (const b of BASES) {
    const mutations = b === "draft" ? [...GENERAL, ...STUDIO] : GENERAL.filter((_, i) => i % 3 === (b.length % 3) || i < 3);
    for (const o of mutations) run({ b, o });
  }
  for (const b of BASES) run({ b, o: [], text: true });
  run({ b: "draft", o: [], allowed: ["botkins"] });
  run({ b: "draft", o: [], allowed: ["local", "botkins"] });
  run({ b: "draft", o: [], stored: true });
  run({ b: "draft", o: [["set", "/components/1/id", "Status Text"], ["set", "/components/0/children/0", "Status Text"]], stored: true });
  run({ b: "draft", o: [["set", "/components/1/id", "Status Text"], ["set", "/components/0/children/0", "Status Text"]] });
  for (const raw of TEXTS) run({ raw });
  run({ big: 100000 });
  out.push({ kind: "format", cases: [[], [{ path: "", message: "m" }], Array.from({ length: 12 }, (_, i) => ({ path: i % 2 ? `/p${i}` : "", message: `m${i}` }))].map((e) => [e.map((x) => [x.path, x.message]), formatRecipeErrors(e)]) });
  write("recipe-validate", out);
});

const DATA = (extra) => ({ show: true, ...extra });
section("recipe-studio", () => {
  const out = [];
  const r = draft();
  const cases = [
    [{ show: false }, null], [{ show: false }, ""], [{ show: false }, "done"], [{ show: true }, "done"], [{ show: true }, undefined], [{ show: false }, "missing"], [{ show: false }, 5], [{}, "done"], [{ show: "x" }, null],
  ];
  for (const [data, state] of cases) {
    let result;
    try { result = { ok: resolveRecipeStudio(r, data, state) }; } catch (error) { result = { err: error.message }; }
    out.push({ kind: "resolve", data, state: state ?? null, undef: state === undefined, ...result });
  }
  // A busier card: shared children, tabs, template lists, modals and decks.
  const busy = draft();
  busy.components[0].children.push("tabs", "rows", "modal", "deck");
  busy.components.push(
    { id: "tabs", component: "Tabs", tabs: [{ title: "Hidden", child: "info" }, { title: "Visible", child: "status" }] },
    { id: "rows", component: "List", children: { componentId: "info", path: "/items" } },
    { id: "modal", component: "Modal", trigger: "status", content: "info" },
    { id: "deck", component: "CardDeck", activeIndex: 1, steps: [{ id: "a", label: "A", child: "info" }, { id: "b", label: "B", child: "status" }] },
  );
  busy.studio.conditions.push({ component: "info", path: "/a~1b", op: "equals", value: 0 }, { component: "info", path: "/flag", op: "present" });
  const data = { show: true, "a/b": 0, flag: false };
  for (const [model, state] of [[data, null], [{ ...data, show: false }, null], [{ ...data, "a/b": "0" }, null], [{ show: true, "a/b": 0 }, null], [{ show: true, "a/b": 0, flag: 1 }, "done"], [{ show: false }, "done"]]) {
    let result;
    try { result = { ok: resolveRecipeStudio(busy, model, state) }; } catch (error) { result = { err: error.message }; }
    out.push({ kind: "resolve", busy: true, data: model, state, ...result });
  }
  for (const [source, event] of [["submit", "receive"], ["status", "receive"], ["submit", "other"], ["", ""]]) out.push({ kind: "transition", source, event, to: recipeStudioTransition(r, source, event) });
  out.push({ kind: "transition", source: "submit", event: "receive", to: recipeStudioTransition({}, "submit", "receive"), bare: true });
  // Expansion.
  for (const [recipeName, model, opts] of [
    ["draft", { show: true }, { surfaceId: "parcel" }], ["draft", { show: true }, { surfaceId: " parcel " , stateId: "done", sendDataModel: true }], ["draft", { show: true }, { surfaceId: "" }],
    ["draft", { show: true }, { surfaceId: "x".repeat(129) }], ["draft", { show: true }, { surfaceId: "p", catalogVersion: 2 }], ["draft", { show: 1 }, { surfaceId: "p" }], ["draft", { show: true }, { surfaceId: "p", stored: true }],
    ["draft", { show: true }, { surfaceId: "p", stateId: "nope" }], ["draft", { show: true }, {}],
    ...["contact-card", "daily-brief", "flight-status", "recipe-card", "track-list", "trip-day"].map((n) => [n, base(n).sampleData, { surfaceId: n }]),
  ]) {
    const recipe = base(recipeName);
    let result;
    try { const e = expandRecipeToA2uiMessages(recipe, model, opts); result = { ok: { surfaceId: e.surfaceId, recipeId: e.recipeId, version: e.version, h: hash(e.messages), n: e.messages.length, first: e.messages[0], components: recipeName === "draft" ? e.messages[1].updateComponents.components : undefined } }; } catch (error) { result = { err: error.message }; }
    out.push({ kind: "expand", recipe: recipeName, data: model, opts, ...result });
  }
  write("recipe-studio", out);
});
