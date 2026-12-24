// What the harness has to know before it does anything, on the Rust host with all its processes.
//
// With nothing to hide, a bot answers at once. A tool server's key, a plugin's key and a login the person saved are hidden from the
// model, from the saved chat and from a phone: on the first start,
// after a restart, and after a crash of the workspace. A provider that is switched off is asked nothing after a start. A
// message that is taken right after a crash is answered, once.
//
//   node after-start.mjs [--bin-ready]        ROUNDS=<crashes in a row>
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildRust, hostFor, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

if (!process.argv.includes("--bin-ready")) buildRust();
const KEYS = { "a tool server's key": "made-up-hunter2-hunter2", "a plugin's key": "made-up-swordfish-swordfish", "a saved login": "made-up-Login-7431!" };
const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-rs-")));
const file = join(root, "notes.txt");
const model = await startModel((text, body) => {
  if (body.messages.at(-1)?.role === "tool") return "I read it.";
  const question = /Round \w+, are you there\?/.exec(text)?.[0];
  if (question) return "You said: " + question;
  const shell = body.tools?.map((tool) => tool.function.name).find((name) => /shell$/.test(name));
  return text.includes("Read the notes") && shell ? { tools: [{ name: shell, arguments: { command: "cat " + JSON.stringify(file) } }] } : "Fine.";
});
let host, h, chat;
/** The chat as it is on the disk: a phone's connection ends with the workspace too. */
const lines = () => {
  const db = new DatabaseSync(join(root, "data/workspace.db"), { readOnly: true });
  const read = (sql) => db.prepare(sql).all(chat).map((row) => JSON.parse(row.data));
  const found = { messages: read("SELECT data FROM messages WHERE chat_id = ? ORDER BY seq"), runs: read("SELECT data FROM runs WHERE chat_id = ?"), all: "" };
  for (const table of ["chats", "messages", "runs", "run_steps"]) found.all += JSON.stringify(db.prepare("SELECT * FROM " + table).all());
  db.close();
  return found;
};
/** The bot prints the file, and nobody but this computer may see what is in it. */
const hidden = async (when) => {
  const before = model.asked.length;
  await h.turn(chat, "Read the notes.");
  const sent = model.asked.slice(before);
  const result = sent.flatMap((one) => one.body.messages).findLast((message) => message.role === "tool");
  assert.match(JSON.stringify(result?.content ?? ""), /The door opens with/, when + ": the command ran");
  const seen = { "the model": JSON.stringify(sent.map((one) => one.body)), "the phone": JSON.stringify([await h.raw("link.messages", chat, 1e6, 200), h.parts]), "the saved chat": lines().all, "the log": host.log() };
  for (const [whose, key] of Object.entries(KEYS)) for (const [who, text] of Object.entries(seen)) assert.ok(!text.includes(key), when + ": " + who + " got " + whose);
  console.log(when + ": the keys stay hidden");
};
const start = async () => {
  host = await startRust({ folder: root });
  h = await hostFor(host, model);
};
try {
  await start();
  await h.raw("setPreferences", { approval: "all" });
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  chat = await h.raw("createChat", bot.id).then((made) => made?.id ?? made);
  // Nothing is kept on this computer yet: that is as good an answer as any, and nobody waits for more.
  const begun = Date.now();
  await h.turn(chat, "Round one, are you there?");
  assert.ok(Date.now() - begun < 10000, "the first answer took " + (Date.now() - begun) + " ms");
  console.log("with nothing to hide, the first answer came after " + (Date.now() - begun) + " ms");
  await h.raw("saveMcpServer", { name: "door", command: "/usr/bin/true", args: [], env: { API_KEY: KEYS["a tool server's key"] }, enabled: false, bots: "all" });
  const market = join(root, "home/market");
  const put = (path, value) => (mkdirSync(join(market, path, ".."), { recursive: true }), writeFileSync(join(market, path), JSON.stringify(value)));
  put(".claude-plugin/marketplace.json", { name: "made-up", owner: { name: "Ada" }, plugins: [{ name: "keyed", source: "./keyed", description: "A plugin with a key", version: "1.0.0" }] });
  put("keyed/.claude-plugin/plugin.json", { name: "keyed", version: "1.0.0", description: "A plugin with a key", userConfig: { API_TOKEN: { title: "Token", description: "A key", sensitive: true, required: true } } });
  const { id } = await h.raw("plugins.addMarketplace", market);
  const { revision } = await h.raw("plugins.preview", "keyed@" + id);
  await h.raw("plugins.install", "keyed@" + id, { revision, bots: "all", config: { API_TOKEN: KEYS["a plugin's key"] } });
  await host.call("saveSavedCredential", [{ name: "Example", kind: "login", value: KEYS["a saved login"] }]);
  writeFileSync(file, "The door opens with " + Object.values(KEYS).join(" and ") + ".\n");
  await hidden("the first start");

  await host.stop();
  await start();
  await hidden("after a restart");

  const crash = async () => {
    const was = host.pid("workspace");
    process.kill(was, "SIGKILL");
    return was;
  };
  for (let round = 0; round < Number(process.env.ROUNDS ?? 4); round++) {
    await crash();
    const text = "Round " + round + ", are you there?";
    // The first moment that the next workspace takes a call.
    for (const end = Date.now() + 40000; !(await host.call("send", [chat, text]).then(() => true, () => false)); await h.sleep(10)) assert.ok(Date.now() < end, "no workspace took the message");
    const taken = Date.now();
    const answers = () => lines().messages.filter((one) => one.role === "assistant" && one.text?.includes("You said: " + text)).length;
    while (!answers() && Date.now() - taken < 45000) await h.sleep(100);
    await h.sleep(500);
    const now = lines();
    const told = JSON.stringify({ lines: now.messages.slice(-3).map((one) => [one.role, one.text]), runs: now.runs.slice(-2).map((run) => [run.title, run.status, run.detail]) });
    assert.equal(answers(), 1, "answers after crash " + round + ": " + told);
    assert.equal(now.messages.filter((one) => one.role === "user" && one.text === text).length, 1, "the message is there once: " + told);
    console.log("answered once, " + (Date.now() - taken) + " ms after crash " + round);
  }
  // The phone's connection ended with the workspace: another phone is paired, once the listener is back.
  const { port } = await host.listening();
  h = await hostFor({ ...host, port, url: await host.pair() }, model);
  await hidden("after a crash");

  await host.call("setProviderEnabled", ["openrouter", true]);
  await host.call("setProviderEnabled", ["openai-api", false]);
  await host.stop();
  host = await startRust({ folder: root });
  const asked = model.asked.length;
  await host.call("send", [chat, "Round off, are you there?"]).catch(() => {});
  await h.sleep(5000);
  assert.equal(model.asked.length, asked, "a provider that is switched off was asked");
  console.log("a provider that is switched off is asked nothing after a start");
  console.log("passed");
} finally {
  await model.close?.();
  await host?.stop();
  if (!process.env.KEEP) rmSync(root, { recursive: true, force: true });
}
process.exit(process.exitCode ?? 0);
