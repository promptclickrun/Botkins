// Helpers the golden-vector generators share.
import { createHash } from "node:crypto";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DESKTOP = path.resolve(HERE, "../../../../desktop/desktop");
export const GOLDEN = path.join(HERE, "golden");
export const hash = (value) => createHash("sha256").update(typeof value === "string" ? value : JSON.stringify(value) ?? "undefined").digest("hex").slice(0, 12);
export const write = (name, data) => {
  fs.mkdirSync(GOLDEN, { recursive: true });
  const packed = zlib.gzipSync(JSON.stringify(data), { level: 9 });
  fs.writeFileSync(path.join(GOLDEN, `${name}.json.gz`), packed);
  console.log(`${name}: ${(packed.length / 1024).toFixed(1)} KB packed`);
};

/** A recipe as the studio test builds it. */
export function draft() {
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

const BUILTINS = ["contact-card", "daily-brief", "flight-status", "recipe-card", "track-list", "trip-day"];
export const base = (name) => name === "draft" ? draft() : JSON.parse(fs.readFileSync(path.join(DESKTOP, "a2ui-recipes", `${name}.recipe.json`), "utf8"));
export const BASES = ["draft", ...BUILTINS];

/** One change to a recipe: ["set", pointer, value], ["del", pointer] or ["push", pointer, value]. */
export function apply(recipe, ops) {
  for (const [kind, pointer, value] of ops ?? []) {
    const tokens = pointer.split("/").filter(Boolean);
    const last = tokens.pop();
    let at = recipe;
    for (const t of tokens) at = at?.[t];
    if (at === undefined || at === null) continue;
    if (kind === "set") at[last] = value;
    else if (kind === "del") Array.isArray(at) ? at.splice(Number(last), 1) : delete at[last];
    else if (kind === "push") (last === "" ? at : at[last]).push(structuredClone(value));
    else if (kind === "copy") at[last] = structuredClone(value === undefined ? at[0] : value);
  }
  return recipe;
}
export const sections = {};
export const section = (name, fn) => { sections[name] = fn; };
