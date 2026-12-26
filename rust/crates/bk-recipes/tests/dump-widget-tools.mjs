// The JavaScript host is frozen and data/widget-tools.json has been edited since: a new run would undo that.
// Writes data/widget-tools.json: the words and schema of render_widget as the JavaScript builds them, for a new
// design and for the two kinds of refresh, so the Rust crate gives a model the same. Run: node tests/dump-widget-tools.mjs
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HomeWidgets } from "../../../../desktop/desktop/home-widgets.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const make = (widget) => {
  const self = { ws: { events: { on() {} }, state: { runs: [], chats: [] } }, saved: new Map(widget ? [["w", { widget }]] : []), reviews: new WeakMap() };
  const chat = { id: "c", botId: "b" };
  const run = widget ? { widgetId: "w", cards: [] } : { cards: [] };
  let found;
  const tool = (name, description, parameters, required, handler, extra = {}) => { found = { name, description, parameters, required, ...extra }; return found; };
  HomeWidgets.prototype.tool.call(self, tool, chat, run, { people: [] }, {});
  return found;
};
const out = { design: make(null), items: make({ id: "w" }), data: make({ id: "w", layout: {} }) };
writeFileSync(join(here, "../data/widget-tools.json"), JSON.stringify(out));
for (const [key, value] of Object.entries(out)) console.log(key, value.name, value.required, Object.keys(value));
