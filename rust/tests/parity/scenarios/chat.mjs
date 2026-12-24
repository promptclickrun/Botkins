// A conversation, as a phone has it: words that stream, thinking, a tool, and what is kept of it.
import { resultOf } from "../model.mjs";

/** The chat's name is asked for on the side, before or after the reply. */
const isTitle = ({ last }) => last.endsWith("Reply with the title.");
const LOOKS = { "\\.look\\.head$": "the first look of a bot is picked by a hash of its random id", "\\.(durationMs|firstTokenMs)$": "a measured time" };

const start = async (h) => {
  await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot");
  const id = await h.raw("createChat", bot.id);
  const chat = await h.until(() => h.chat(id?.id ?? id), "the new chat");
  return { bot, chat };
};

export default [
  {
    name: "a first reply",
    ignore: LOOKS,
    model: (text) => (/title/i.test(text) ? "A greeting" : { thinking: "They greet me.", text: "Hello there, how are you?" }),
    async run(h) {
      const { bot, chat } = await start(h);
      h.keep("bot", h.parts.bots.find((one) => one.id === bot.id));
      h.keep("messages", await h.turn(chat.id, "Hi!"));
      await h.until(() => h.chat(chat.id).title === "A greeting", "the chat's name");
      h.keep("chat", h.chat(chat.id));
      h.keep("runs", h.parts.runs);
      h.keep("asked", h.model.asked.sort((a, b) => isTitle(a) - isTitle(b)).map((one) => one.last));
    },
  },
  {
    name: "what the model is told",
    model: () => "Fine.",
    async run(h) {
      const { chat } = await start(h);
      await h.turn(chat.id, "Hi!");
      const { body } = h.model.asked.find((one) => !isTitle(one));
      h.keep("tools", body.tools?.map((tool) => tool.function.name).sort());
      h.keep("system", body.messages.filter((message) => message.role === "system"));
      h.keep("messages", body.messages.filter((message) => message.role !== "system"));
      h.keep("schemas", Object.fromEntries((body.tools ?? []).map((tool) => [tool.function.name, tool.function])));
    },
  },
  {
    name: "a tool is used",
    ignore: LOOKS,
    model(text, body) {
      if (isTitle({ last: text })) return "A word";
      const said = resultOf(body);
      if (said !== null) return "It said: " + said.trim().slice(0, 80);
      const shell = body.tools.find((tool) => /shell$/.test(tool.function.name)).function.name;
      return { tools: [{ name: shell, arguments: { command: "echo parity", description: "Says a word" } }] };
    },
    async run(h) {
      const { chat } = await start(h);
      // Nobody is asked first.
      await h.raw("setPreferences", { approval: "all" });
      h.keep("messages", await h.turn(chat.id, "Say parity."));
      h.keep("runs", h.parts.runs);
    },
  },
];
