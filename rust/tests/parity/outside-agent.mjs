// A workspace that let an outside agent in, on the Rust host with all its processes.
//
// Ordinary chats go on beside it, several at once, while the agent looks into its Inbox all the time and the Usage page is
// open. A message and a task reach the agent, and its answers come back. After a restart it all goes on. Nothing in the
// host breaks off on the way.
//
//   node outside-agent.mjs [--bin-ready]
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRust, hostFor, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

if (!process.argv.includes("--bin-ready")) buildRust();
const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-rs-")));
const model = await startModel((text) => {
  const question = /Round [\w-]+, are you there\?/.exec(text)?.[0];
  return question ? "You said: " + question : "Fine.";
});
let host, h, token, watching;
const start = async () => {
  host = await startRust({ folder: root, env: { BOTKINS_EXTERNAL_PORT: "free" } });
  h = await hostFor(host, model);
};
const agent = async (path, body) => {
  const answer = await fetch("http://127.0.0.1:" + host.external + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token && { authorization: "Bearer " + token }) },
    body: JSON.stringify(body),
  });
  const read = await answer.json();
  assert.ok(answer.ok, path + ": " + JSON.stringify(read));
  return read;
};
let key = 0;
const act = (bot, input) => agent("/v1/inbox/mutate", { botId: bot, version: 1, idempotencyKey: "k" + ++key, ...input });
/** The agent looks into its Inbox and somebody has the Usage page open, over and over. Gives what ends it, and how often it was. */
const watch = (bot) => {
  let on = true, looks = 0;
  const again = async (work) => { while (on) (await work(), looks++); };
  const all = Promise.all([again(() => agent("/v1/inbox/available", { botId: bot })), again(() => agent("/v1/inbox/read", { botId: bot })), again(() => host.call("usage", [30, {}]))]);
  return async () => ((on = false), await all, looks);
};
/** The request that waits for the agent and whose text has `words`. */
const request = (bot, words) =>
  h.until(async () => (await agent("/v1/inbox/available", { botId: bot })).requests.find((item) => JSON.stringify(item).includes(words)), "the agent's request: " + words, 20000);
const answer = async (bot, words, text) => {
  const { requestId } = await request(bot, words);
  const { leaseId } = await act(bot, { type: "claim", requestId });
  await act(bot, { type: "acknowledge", requestId, leaseId });
  await act(bot, { type: "complete", requestId, leaseId, text });
};
const rounds = async (bot, name) => {
  const chats = await Promise.all([1, 2, 3].map(() => h.raw("createChat", bot).then((made) => made?.id ?? made)));
  const stop = (watching = watch(bot));
  await Promise.all(chats.map(async (chat, at) => {
    for (const turn of ["one", "two", "three"]) {
      const words = "Round " + [name, at, turn].join("-") + ", are you there?";
      await host.call("send", [chat, words]);
      await h.until(async () => (await h.raw("link.messages", chat, 1e6, 50)).messages.some((line) => line.role === "assistant" && line.text?.includes("You said: " + words)), "the answer to " + words, 45000);
    }
  }));
  const looks = await stop();
  watching = null;
  console.log(name + ": nine turns in three chats were answered, beside " + looks + " looks at the Inbox and the Usage page");
  return chats[0];
};
try {
  await start();
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
  const { id: bot } = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  const all = { mode: "all" };
  const overrides = { bots: { view: all, send: all, receive: all }, resources: { tasks: { mode: "all", actions: ["read", "write"] } } };
  const { code } = await host.call("externalAgentCreateInvitation", [{ roleId: "xt_collaborator", overrides }]);
  ({ token } = await agent("/v1/enroll", { code, profile: { name: "Scout" } }));
  const chat = await rounds(bot, "first");

  const text = async () => JSON.stringify(await h.raw("link.messages", chat, 1e6, 100));
  await host.call("send", [chat, "@Scout look into the roof"]);
  await answer(bot, "look into the roof", "@Robin The roof is fine.");
  await h.until(async () => (await host.call("externalAgentsOverview")).principals[0].queuedItems.length === 0, "the answered request");
  const { principals } = await host.call("externalAgentsOverview");
  await host.call("saveTask", [{ title: "Count the seedlings", status: "ready", assignee: { kind: "external", id: principals[0].id } }]);
  await answer(bot, "Count the seedlings", "@Robin There are 42.");
  const task = await h.until(() => h.parts.tasks?.find((one) => one.title === "Count the seedlings" && one.status === "review"), "the task's answer", 20000);
  assert.match(JSON.stringify(task), /There are 42/);
  console.log("a message and a task reached the agent, and both answers came back");
  assert.ok((await text()).includes("You said: "), "the chat is still there");

  // From the phone, whose keyboard writes ’ for ': a letter of several bytes anywhere at the start is no reason not to take a message.
  const [{ id: main }] = [h.parts.chats.find((one) => one.main && one.botId === bot)];
  for (const where of [main, chat]) for (const letter of ["’", "🌱", "é"]) for (const before of [6, 7, 8, 9, 10]) {
    const said = "Wednesdays".slice(0, before) + letter + "s " + (where === main ? "main" : "own") + " chat";
    await h.raw("send", where, said);
    await h.until(async () => (await h.raw("link.messages", where, 1e6, 100)).messages.some((line) => line.role === "user" && line.text?.includes(said)), "the message " + said, 20000);
  }
  console.log("the phone's messages are taken whatever letters they begin with");

  const was = host.pid("workspace");
  await rounds(bot, "second");
  assert.equal(host.pid("workspace"), was, "the workspace was started again on the way");
  await host.stop();
  await start();
  await rounds(bot, "restarted");
  assert.ok(!/panicked|broke off|asked for again/.test(host.log()), "the host's log: " + host.log().slice(-2000));
  console.log("passed");
} finally {
  if (watching) await Promise.race([watching().catch(() => {}), h.sleep(3000)]);
  if (process.exitCode || process.env.KEEP) console.log(host?.log().slice(-3000));
  await model.close?.();
  await host?.stop();
  if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
