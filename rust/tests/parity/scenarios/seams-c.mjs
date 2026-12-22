// Computer use reaching the models it is asked of, the browser it fills and the voice it speaks with.
// Everything here is on this computer and every value is made up: nothing takes a picture of the screen,
// moves the pointer, opens a page or plays a sound.
import { MODEL, resultOf } from "../model.mjs";

/** The model rows computer use offers beside the chat models, and what the picker says of them. */
const live = (answer) => (answer ?? []).filter((model) => model.computerDuplex).map((model) => structuredClone(model));

export default [
  {
    name: "computer use: the live models a key provider offers",
    model: () => "ok",
    async run(h) {
      await h.raw("providerConfigure", "openai-api", {
        baseUrl: h.model.baseUrl,
        api: "completions",
        name: "Local",
        models: [{ id: MODEL }, { id: "gpt-realtime" }, { id: "gpt-realtime-mini", name: "Small" }, { id: "my-live", api: "realtime", name: "Mine" }, { id: "gpt-realtime-2", api: "decisions" }],
      });
      for (const [label, options] of [["computer use", { computerUse: true }], ["chat", {}], ["one provider", { computerUse: true, provider: "openai-api" }]]) {
        const answer = await h.raw("models", options);
        h.keep(label, { live: live(answer), ids: answer.map((model) => model.provider + "/" + model.id) });
      }
      // The only provider that is on can't be turned off, and its models stay.
      await h.try("setProviderEnabled", "openai-api", false);
      h.keep("off", live(await h.raw("models", { computerUse: true })));
    },
  },
  {
    name: "secure input: a password for an app's field is checked against what computer use saw",
    model: (text, body) => {
      if (!text.includes("Sign in")) return "ok";
      const told = resultOf(body);
      if (told !== null) return "Told: " + told;
      // The secure inputs are tools a model looks up first; they are called through `tool_call`.
      const bridge = body.tools?.find((item) => item.function.name.endsWith("tool_call"))?.function.name;
      const fields = [{ key: "password", label: "Password", kind: "password" }];
      const args = { operation: "native_fill", title: "Sign in", fields, target: { pid: 42, element_token: "e1" } };
      return { tools: [{ name: bridge, arguments: { name: "request_secure_input", args } }] };
    },
    async run(h) {
      await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
      const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
      const made = await h.raw("createChat", bot.id);
      const chat = made.id ?? made;
      await h.until(() => h.chat(chat), "the new chat");
      const messages = await h.turn(chat, "Sign in to the app");
      h.keep("answer", messages.at(-1)?.text);
    },
  },
];
