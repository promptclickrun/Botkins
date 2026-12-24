// What this computer's own window and command line read of the workspace: `snapshot`, the call
// that only they make (a phone has the link's parts).
const PARTS = ["bots", "chats", "runs", "requests", "settings", "tasks", "panels", "chatSections", "team", "childWork", "streams", "queued"];

// A bot's look is picked from its id, which each host makes up for itself; what pairs with a host is its own.
const LOOK = {
  "\\.look\\.head$": "the first look of a bot is picked by a hash of its random id",
  "\\.timing\\.|\\.firstTokenMs$": "measured",
  "\\.eventId$|\\.reasoning\\[\\d+\\]\\.id$": "the engine makes these ids up",
};

/** Keeps the names of the snapshot's fields, and each of the fields that are a person's things. */
const look = async (h, label) => {
  const state = await h.host.call("snapshot", []);
  h.keep(label + ": fields", Object.keys(state).sort());
  for (const part of PARTS) h.keep(label + ": " + part, state[part]);
  // The spaces as the window lists them; their panels are the spaces' own scenarios.
  h.keep(label + ": spaces", (state.spaces ?? []).map(({ id, name, builtin }) => ({ id, name, builtin })));
  return state;
};

const start = async (h) => {
  await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot");
  const id = await h.raw("createChat", bot.id);
  const chat = await h.until(() => h.chat(id?.id ?? id), "the new chat");
  return { bot, chat };
};

export default [
  {
    name: "a new computer",
    ignore: LOOK,
    async run(h) {
      await look(h, "new");
    },
  },
  {
    name: "after a reply and some changes",
    ignore: { ...LOOK, "runs\\[\\d+\\]\\.toolSchema\\.(chars|tokens)$": "The tool that searches chats says nothing of several harnesses here, which is a few tokens less" },
    model: (text) => (/title/i.test(text) ? "A greeting" : { thinking: "They greet me.", text: "Hello there, how are you?" }),
    async run(h) {
      const { bot, chat } = await start(h);
      await h.turn(chat.id, "Hi!");
      await h.until(() => h.chat(chat.id)?.title === "A greeting", "the title");
      await look(h, "replied");
      await h.raw("renameChat", chat.id, "Greetings");
      await h.raw("setPreferences", { appearance: { theme: "dark" } });
      await h.raw("createChat", bot.id);
      await h.until(() => h.chat(chat.id)?.title === "Greetings" && h.parts.chats.length >= 2, "the changes");
      await look(h, "changed");
    },
  },
];
