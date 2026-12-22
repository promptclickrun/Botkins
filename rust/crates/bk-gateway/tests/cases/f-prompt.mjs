import { clone, load, run, write } from "../lib.mjs";

const { leadingSystemText, setRequestPrompt, setOutputSchema } = await load("harness/request-prompt.mjs");

const text = (t) => ({ type: "text", text: t });
const bodies = {
  messages: [
    { model: "m", system: "S", messages: [{ role: "user", content: "hi" }] },
    { model: "m", system: [text("A"), text("B")], messages: [{ role: "user", content: "hi" }] },
    { model: "m", system: [{ ...text("A"), cache_control: { type: "ephemeral" } }, { ...text("B"), cache_control: { type: "ephemeral", ttl: "1h" } }], messages: [] },
    { model: "m", system: [{ ...text("A"), cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "x" }], tools: [{ name: "t" }] },
    { model: "m", messages: [{ role: "user", content: "x" }] },
    { model: "m", system: [{ text: 5 }], messages: [] },
    { model: "m", system: [], messages: [] },
    { model: "m", system: "S" },
    { model: "m", system: "S", messages: "not a list" },
  ],
  responses: [
    { model: "m", instructions: "I", input: [{ role: "user", content: "hi" }] },
    { model: "m", input: [{ role: "system", content: "S" }, { role: "user", content: "hi" }] },
    { model: "m", input: [{ role: "developer", content: [text("D")] }, { role: "user", content: "hi" }] },
    { model: "m", input: [{ role: "user", content: "hi" }] },
    { model: "m", input: "plain text input" },
    { model: "m", instructions: "I", prompt: { id: "p" }, messages: [1], input: [{ role: "developer", content: "D" }] },
    { model: "m", instructions: "I" },
    { model: "m" },
    { model: "m", input: [{ role: "system", content: "S" }, { role: "developer", content: "D" }, { role: "user", content: "x" }] },
  ],
  chat: [
    { model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "hi" }] },
    { model: "m", messages: [{ role: "developer", content: [text("D"), text("E")] }, { role: "user", content: "hi" }, { role: "system", content: "again" }] },
    { model: "m", messages: [{ role: "user", content: "hi" }] },
    { model: "m", messages: [{ role: "user", content: [{ type: "text", text: "<system-update>\nToday's date is now: Mon Jan 05 2026\n</system-update>" }] }, { role: "user", content: "next" }] },
    { model: "m", messages: [{ role: "user", content: "<system-update>\nToday's date is now: Mon Jan 05 2026\n</system-update>" }, { role: "user", content: "next" }] },
    { model: "m", messages: [{ role: "user", content: "<system-update>\nToday's date is now: Mon Jan 05 2026\n</system-update>" }, { role: "assistant", content: "next" }] },
    { model: "m", messages: [{ role: "user", content: "<system-update>\nToday's date is now: Mon Jan 5 2026\n</system-update>" }, { role: "user", content: "next" }] },
    { model: "m", messages: [{ role: "user", content: "x <system-update>\nToday's date is now: Mon Jan 05 2026\n</system-update>" }, { role: "user", content: "next" }] },
    { model: "m" },
    { model: "m", messages: null },
  ],
};
const odd = [null, 5, "text", [], { system: null }];
const schemas = [null, { type: "object", properties: { a: { type: "string" } } }, {}, undefined];

const lead = [];
for (const [api, list] of Object.entries(bodies)) for (const body of [...list, ...odd.filter((o) => o && typeof o === "object" && !Array.isArray(o))]) for (const shape of [body, { ...body, system: { odd: 1 } }, { ...body, instructions: ["x"] }]) lead.push({ i: { api, body: shape }, o: run(() => leadingSystemText(clone(shape), api)) });
write("prompt-leading", lead);

const set = [];
for (const [api, list] of Object.entries(bodies)) {
  for (const body of list) {
    for (const prompt of ["P", "Prompt line\nSecond"]) {
      for (const removeDateFrames of [false, true]) {
        const copy = clone(body);
        const result = run(() => { setRequestPrompt(copy, api, prompt, { removeDateFrames }); return copy; });
        set.push({ i: { api, body, prompt, removeDateFrames }, o: result });
      }
    }
  }
}
write("prompt-set", set);

const out = [];
for (const [api, list] of Object.entries(bodies)) {
  for (const body of list.slice(0, 4)) {
    for (const schema of schemas) {
      const input = clone(body);
      if (api === "messages") input.output_config = { effort: "high" };
      if (api === "responses") input.text = { verbosity: "low" };
      const copy = clone(input);
      const result = run(() => { setOutputSchema(copy, api, schema === undefined ? undefined : clone(schema)); return copy; });
      out.push({ i: { api, body: input, schema: schema ?? null }, o: result });
    }
  }
}
write("prompt-schema", out);
