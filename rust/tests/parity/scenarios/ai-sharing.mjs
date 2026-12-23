// The person's AI sharing choice on a computer (the setting "aiSharing"): missing, "allow" and "deny". takeover.mjs opens
// what each of these leaves with the other host and with the first one again, so the choice has to come through as it is.
import assert from "node:assert/strict";

const HANGS = { text: "one two three ".repeat(400), pace: 100 };
const isTitle = (text) => text.startsWith("<conversation>") && text.endsWith("Reply with the title.");
const model = (text) => (isTitle(text) ? "A short talk" : text.includes("Take your time") ? HANGS : "Done.");

/** A call as this computer's own window makes it. The answer is kept. */
const win = async (h, method, ...args) => {
  let said;
  try {
    said = { ok: (await h.host.call(method, args)) ?? null };
  } catch (error) {
    said = { error: error?.message ?? String(error) };
  }
  h.keep("window " + method, said);
};
const choice = (h) => h.parts.settings?.aiSharing ?? null;
const setup = async (h) => {
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  const made = await h.raw("createChat", bot.id);
  const id = made?.id ?? made;
  await h.until(() => h.chat(id), "the new chat");
  await h.raw("renameChat", id, "Talk");
  return { bot, id };
};
const messages = async (h, id) => (await h.raw("link.messages", id, 1e6, 200)).messages.map((one) => [one.role, one.content]);
const routine = async (h, bot) => {
  const made = await h.raw("createRoutine", { botId: bot.id, name: "Morning", prompt: "Say good morning.", cadence: { kind: "daily", time: "07:30" }, timezone: "UTC", deliver: { to: "none" } });
  return made?.id ?? made?.chatId ?? made;
};
/** Everything that would carry something to a provider, by a phone. */
const held = async (h, id, routine) => {
  await h.try("send", id, "Hello there.");
  await h.try("send", id, "Hello later.", { delivery: "queue" });
  await h.try("send", id, "/cost");
  await h.try("sideQuestion", id, "why?");
  await h.try("link.voice.transcribe", { audio: Buffer.from("not a recording").toString("base64"), format: "wav" });
  await h.try("link.voice.speak", { text: "Hello." });
  await h.try("link.voice.live", { chatId: id });
  await h.try("link.voice.previewLive", { provider: "openai", voice: "marin", text: "Hi" });
  await h.try("link.voice.previewLive", { id: "nothing", stop: true });
  await h.try("runRoutine", routine);
};

/** A one-time routine that comes due with the next minute, or the one after it when that is too near. */
const soon = async (h, bot) => {
  const at = new Date(Math.ceil((Date.now() + 8000) / 60000) * 60000);
  const [date, time] = at.toISOString().split("T");
  const made = await h.raw("createRoutine", { botId: bot.id, name: "Once", prompt: "Say it once.", cadence: { kind: "once", date, time: time.slice(0, 5) }, timezone: "UTC", deliver: { to: "none" } });
  return { id: made?.id ?? made?.chatId ?? made, at: at.getTime() };
};

export default [
  {
    name: "nobody was asked: nothing is refused, and only the computer's own window can say",
    model,
    strict: true,
    async run(h) {
      const { bot, id } = await setup(h);
      h.keep("no choice", choice(h));
      for (const wrong of ["maybe", null, true, "", {}]) await win(h, "setPreferences", { aiSharing: wrong });
      // A phone changes neither the choice nor what came with it.
      const before = h.parts.settings.foldTools;
      for (const patch of [{ aiSharing: "allow" }, { aiSharing: "deny" }, { aiSharing: null }, { foldTools: !before, aiSharing: "allow" }]) await h.try("setPreferences", patch);
      await h.sleep(500);
      h.keep("unchanged", [choice(h), h.parts.settings.foldTools === before]);
      await h.turn(id, "Hello.");
      h.keep("answered", await messages(h, id));
      const ran = await routine(h, bot);
      await h.raw("runRoutine", ran);
      await h.until(async () => (await h.raw("routineRuns", ran))?.runs?.[0]?.status === "Completed", "the routine run", 60000);
    },
  },
  {
    name: "deny ends the reply under way and holds every turn, whoever asks",
    model,
    strict: true,
    async run(h) {
      const { bot, id } = await setup(h);
      const ran = await routine(h, bot);
      await h.turn(id, "Hello.");
      const once = await soon(h, bot);
      const asked = h.model.asked.length;
      await h.raw("send", id, "Take your time.");
      await h.until(() => h.model.asked.length > asked && h.parts.live?.streams?.[id], "a slow reply", 30000);
      await win(h, "setPreferences", { aiSharing: "deny" });
      await h.idle(id);
      await h.until(() => choice(h) === "deny", "the choice");
      h.keep("the reply ended", h.parts.runs.filter((run) => run.chatId === id).map((run) => run.status));
      const said = (await messages(h, id)).length;
      const sofar = h.model.asked.length;
      await held(h, id, ran);
      // A routine that comes due starts nothing either.
      await h.sleep(Math.max(0, once.at - Date.now()) + 20000);
      h.keep("came due", ((await h.raw("routineRuns", once.id))?.runs ?? []).map((run) => run.status));
      h.keep("nothing was added", (await messages(h, id)).length - said);
      assert.equal(h.model.asked.length, sofar, "no model was asked");
      h.keep("no run was made", [h.parts.runs.filter((run) => run.chatId === id).length, ((await h.raw("routineRuns", ran))?.runs ?? []).map((run) => run.status)]);
    },
  },
  {
    name: "allow makes work possible again",
    model,
    strict: true,
    async run(h) {
      const { id } = await setup(h);
      await win(h, "setPreferences", { aiSharing: "deny" });
      await h.try("send", id, "Hello.");
      await win(h, "setPreferences", { aiSharing: "allow" });
      await h.until(() => choice(h) === "allow", "the choice");
      await h.turn(id, "Hello.");
      h.keep("answered", await messages(h, id));
    },
  },
];
