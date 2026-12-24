// Writes src/tools.json: the descriptions and schemas of the workflow tools, as workflows.mjs defines them.
// The words are what models read, so they are taken from the JavaScript and never retyped. node tests/tools.mjs
import { writeFileSync } from "node:fs";
import { Workflows } from "../../../../desktop/desktop/workflows.mjs";

const wf = Object.create(Workflows.prototype);
wf.ws = { state: {}, closing: false };
const bot = { id: "\u0000BOT\u0000", name: "Bot" };
const tools = wf.tools(bot, { id: "c" }, { id: "r" }, null, { catalog: true });
const out = tools.map(({ name, description, shortDescription, fullDescription, parameters, fullParameters, inputExamples, family }) => ({
  name, description, ...(shortDescription && { shortDescription }), ...(fullDescription && { fullDescription }), parameters,
  ...(fullParameters && { fullParameters }), ...(inputExamples && { inputExamples }), family,
}));
writeFileSync(new URL("../src/tools.json", import.meta.url), JSON.stringify(out));
console.log(out.map((tool) => tool.name).join(" "));
