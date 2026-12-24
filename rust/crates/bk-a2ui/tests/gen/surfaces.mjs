// Components, messages and surfaces: the official examples, the recipes, the overflow surfaces, the spec
// cases, and mutations of every component.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { host, rec, repo, share, R, F, M } from "./lib.mjs";
import { overflowCases } from "../../../../../desktop/test/fixtures/a2ui-overflow-cases.mjs";

const BASIC = host.A2UI_BASIC_CATALOG_ID;
const BOTKINS = host.A2UI_BOTKINS_CATALOG_ID;
const fixtures = "desktop/test/fixtures/a2ui-v1_0";
const read = (path) => JSON.parse(readFileSync(join(repo, path), "utf8"));

export const applyWrap = (existing, messages, meta, options) => {
  const o = { ...options };
  if (Array.isArray(o.legacyComponentIds)) o.legacyComponentIds = new Set(o.legacyComponentIds);
  const result = host.applyA2uiMessages(existing, messages, meta, o);
  return { ...result, surfaces: [...result.surfaces] };
};

/** The first surface a run of messages leaves. */
export const surfaceOf = (messages) => [...host.applyA2uiMessages([], messages, {}, {}).surfaces.values()][0];

export const sets = {};

export async function run() {
  // ── message sets ──
  for (const file of readdirSync(join(repo, fixtures, "examples")).filter((f) => f.endsWith(".json")).sort()) {
    const raw = read(`${fixtures}/examples/${file}`);
    sets[`ex:${file.replace(".json", "")}`] = Array.isArray(raw) ? F(`${fixtures}/examples/${file}`) : raw.messages ? F(`${fixtures}/examples/${file}`, "messages") : [raw];
  }
  sets["contact"] = readFileSync(join(repo, fixtures, "cases/contact_form_example.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  for (const file of readdirSync(join(repo, "desktop/test/fixtures/a2ui-recipes")).filter((f) => f.endsWith(".json")).sort()) {
    sets[`recipe:${file.slice(0, 2)}`] = F(`desktop/test/fixtures/a2ui-recipes/${file}`, "messages");
  }
  for (const [name, components, dataModel] of overflowCases()) {
    sets[`overflow:${name}`] = [{ version: "1.0", createSurface: { surfaceId: name.replace(/\W+/g, "-"), catalogId: BOTKINS, components, dataModel } }];
  }
  const sharedSets = {};
  for (const [name, value] of Object.entries(sets)) sharedSets[name] = value && value.$file ? value : share(`set:${name}`, value);

  for (const [name, messages] of Object.entries(sharedSets)) {
    await rec("messages", "validateMessages", [messages], (m) => host.validateA2uiMessages(m));
    await rec("messages", "apply", [messages], (m) => applyWrap([], m, {}, {}));
    await rec("surfaces", "summarize", [messages], (m) => host.summarizeA2uiSurface(surfaceOf(m)));
    await rec("surfaces", "pending", [messages], (m) => host.pendingA2uiDecisions(surfaceOf(m)));
    await rec("surfaces", "tree", [messages], (m) => host.validateSurfaceTree(surfaceOf(m)));
    await rec("surfaces", "unsupported", [messages], (m) => host.hasUnsupportedA2uiComponent(surfaceOf(m)));
  }

  // ── the spec cases: every case as a message, as a renderer message and as a catalog ──
  for (const file of readdirSync(join(repo, fixtures, "cases")).filter((f) => f.endsWith(".json")).sort()) {
    const doc = read(`${fixtures}/cases/${file}`);
    const run1 = { "agent_to_renderer.json": ["validateMessage", (d) => host.validateA2uiMessage(d)], "renderer_to_agent.json": ["validateRendererMessage", (d) => host.validateRendererToAgentMessage(d)], "catalog_definition.json": ["validateCatalog", (d) => host.validateCatalogDefinition(d)] }[doc.schema];
    if (!run1) continue;
    for (let i = 0; i < doc.tests.length; i++) {
      const data = F(`${fixtures}/cases/${file}`, "tests", i, "data");
      await rec("spec", run1[0], [data], run1[1], `${file}#${i}`);
      if (doc.schema === "agent_to_renderer.json") await rec("spec", "applyOne", [[data]], (m) => applyWrap([], m, {}, {}));
    }
  }

  // ── every component, whole and broken ──
  const seen = new Map();
  const collect = (messages, catalogId) => {
    for (const message of messages) {
      const body = message.createSurface ?? message.updateComponents;
      const catalog = message.createSurface?.catalogId ?? catalogId ?? BASIC;
      for (const comp of body?.components ?? []) {
        const key = `${catalog}|${comp.component}`;
        const list = seen.get(key) ?? [];
        if (list.length < 2 && !list.some((c) => JSON.stringify(c) === JSON.stringify(comp))) seen.set(key, [...list, { catalog, comp }]);
      }
    }
  };
  for (const [name, value] of Object.entries(sets)) collect(value && value.$file ? JSON.parse(JSON.stringify(read(value.$file).messages ?? read(value.$file))) : value);
  const junk = [null, 5, "", [], {}, true, R("", "x", 3000), "x"];
  const pastOutcomes = new Map();
  let counter = 0;
  let nth = 0;
  for (const [, list] of seen) {
    for (const { catalog, comp } of list) {
      const opts = { surfaceCatalogId: catalog };
      const name = `comp:${nth++}`;
      const base = share(name, comp);
      await rec("components", "validateComponent", [base, opts], (c, o, i = 0) => host.validateA2uiComponent(c, i, o));
      await rec("components", "validateComponent", [{ id: comp.id, component: comp.component }, opts], (c, o, i = 0) => host.validateA2uiComponent(c, i, o));
      for (const key of Object.keys(comp)) {
        if (key === "component") continue;
        for (const variant of [{ drop: true }, ...junk.map((value) => ({ value }))]) {
          const mutated = { ...comp };
          if (variant.drop) delete mutated[key];
          else mutated[key] = variant.value?.$rep ? variant.value.$rep[1].repeat(variant.value.$rep[2]) : variant.value;
          let outcome;
          try {
            host.validateA2uiComponent(structuredClone(mutated), 0, opts);
            outcome = "ok";
          } catch (error) {
            outcome = error.message;
          }
          // Keep the first few distinct refusals of each field, so every wording is checked once.
          const bucket = `${comp.component}|${key}`;
          const seenHere = pastOutcomes.get(bucket) ?? new Set();
          const shape = outcome.replace(/\d+/g, "#");
          if (seenHere.has(shape) || seenHere.size >= 2) continue;
          seenHere.add(shape);
          pastOutcomes.set(bucket, seenHere);
          counter += 1;
          await rec("components", "validateComponent", [variant.drop ? M(name, [key]) : M(name, [key], variant.value), opts], (c, o, i = 0) => host.validateA2uiComponent(c, i, o));
        }
      }
    }
  }
  console.log(`components: ${counter} mutated`);

  // ── component ids and options ──
  const idCases = ["root", "a", "_x", "item_1", "Item1", "1a", "a-b", "a b", "a.b", "é", "ünï", "😀", "a😀", "", " ", " a ", "a\n", "x".repeat(129), "x".repeat(128), "x".repeat(130), "a\u200d", "٣", "a٣", "\u0301a", "a\u0301", 5, null, undefined, {}, [], true];
  for (const id of idCases) {
    for (const legacy of [undefined, ["a-b", "a b", " a ", ""]]) {
      await rec("components", "componentIds", [{ id: id?.$rep ?? id, component: "Text", text: "hi" }, 0, { legacyComponentIds: legacy }], (c, i, o) => host.validateComponentIds(c, i, { ...o, legacyComponentIds: o.legacyComponentIds && new Set(o.legacyComponentIds) }));
      await rec("components", "validateComponentLegacy", [{ id, component: "Text", text: "hi" }, { legacyComponentIds: legacy }], (c, o) => host.validateA2uiComponent(c, 0, { ...o, legacyComponentIds: o.legacyComponentIds && new Set(o.legacyComponentIds) }));
    }
  }
  const compOpts = [{}, { allowUnknownComponents: true }, { surfaceCatalogId: BOTKINS }, { surfaceCatalogId: "https://x.example/none.json" }, { surfaceCatalogId: "https://x.example/c.json", extraCatalogs: [{ catalogId: "https://x.example/c.json", components: { Gauge: { properties: { value: { type: "number" }, kids: { $ref: "common_types.json#/$defs/ChildList" } } } } }] }, { surfaceCatalogId: "https://x.example/c.json", inlineCatalogs: [{ catalogId: "https://x.example/c.json", components: { Gauge: { properties: { value: { type: "number" }, kid: { $ref: "common_types.json#/$defs/ComponentId" }, href: { type: "string", "x-a2ui-url-context": "navigation" } } } } }] }];
  const odd = [undefined, null, 5, "s", [], {}, { id: "a" }, { component: "Text" }, { id: "a", component: 5 }, { id: "a", component: "Nope" }, { id: "a", component: "Surface" }, { id: "a", component: "Gauge", value: 5 }, { id: "a", component: "Gauge", value: "x" }, { id: "a", component: "Gauge", kids: ["b"], extra: 1 }, { id: "a", component: "Gauge", kid: "b", href: "javascript:x" }, { id: "a", component: "Gauge", kid: "b", href: "https://example.com/" }, { id: "a", component: "Gauge", kid: 5 }, { id: "a", component: "Text", text: "x", "@catalogId": BOTKINS }, { id: "a", component: "Text", text: "x", "@catalogId": BASIC }, { id: "a", component: "Text", text: "x", "@catalogId": "https://x.example/zzz.json" }, { id: "a", component: "Text", text: "x", "@catalogId": 5 }, { id: "a", component: "Text", text: "x", "@accessibility": { label: "L", description: "D" } }, { id: "a", component: "Text", text: "x", "@accessibility": { label: 5 } }, { id: "a", component: "Text", text: "x", "@accessibility": [] }, { id: "a", component: "Text", text: "x", "@metadata": { a: 1 } }, { id: "a", component: "Text", text: "x", "@metadata": 5 }, { id: "a", component: "Text", text: "x", weight: 2 }, { id: "a", component: "Text", text: "x", weight: "2" }, { id: "a", component: "Text", text: "x", weight: -1 }, { id: "a", component: "Text", text: "x", weight: 0 }, { id: "a", component: "Text", text: "x", weight: 1001 }, { id: "a", component: "Text", text: "x", __proto__: { y: 1 } }, JSON.parse('{"id":"a","component":"Text","text":"x","__proto__":{"y":1}}'), JSON.parse('{"id":"a","component":"Text","text":{"@path":"/a","__proto__":1}}'), { id: "a", component: "Text", text: "x", unknownProp: 1 }, { id: "a", component: "Text", text: { "@path": "/x" } }, { id: "a", component: "Text", text: { "@call": "formatString", args: { value: "x" } } }, { id: "a", component: "Text", text: { "@call": "nope", args: {} } }, { id: "a", component: "Text", text: { "@call": "formatDate", args: { value: "x", format: "y" }, returnType: "string" } }, { id: "a", component: "Text", text: { "@call": "formatDate", args: { value: "x", format: "y" }, returnType: "number" } }, { id: "a", component: "Text", text: { "@call": "formatString", catalogId: BOTKINS, args: { value: "x" } } }, { id: "a", component: "Text", text: { "@call": "getThemeMode", catalogId: BOTKINS } }, { id: "a", component: "Text", text: { "@call": "getThemeMode" } }];
  for (const o of compOpts) for (const c of odd) await rec("components", "validateComponent", [c, o, 2], (cc, oo, i) => host.validateA2uiComponent(cc, i, oo));
}
