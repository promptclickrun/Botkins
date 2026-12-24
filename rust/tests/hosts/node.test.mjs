// Two computers of one owner, one on the JavaScript host and one on this one: a bot on the first looks up what the second
// offers, runs a command on it and moves a file there and back (node_exec and the other node tools). Both are signed in to one
// profile, whose service is a stand-in here.
//
//   BOTKINS_TEST_DESKTOP=<folder>   the `desktop` folder of another version of the JavaScript host, such as the released one
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { phone, startJs, startRust } from "../parity/lib.mjs";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";
import { startProfileService } from "./profile-service.mjs";

const until = async (what, probe, ms = 60000) => {
  for (const end = Date.now() + ms; ; await new Promise((done) => setTimeout(done, 100))) {
    const found = await probe();
    if (found) return found;
    if (Date.now() > end) throw new Error("Timed out waiting for " + what);
  }
};
const signIn = async (host, label) => {
  if (host.kind === "js") return void (await host.profile("start", label), await host.profile("finish"));
  await host.call("profileStart", [label]);
  await host.call("profileFinish");
};

/** A bot on a host that `asks` uses a computer on a host that `answers`. */
async function use(t, asks, answers) {
  const service = await startProfileService();
  t.after(() => service.close());
  const env = { BOTKINS_PROFILE_ORIGIN: service.origin };
  const studio = await answers({ env });
  t.after(() => studio.stop());
  // The bots of the owner's Mac use its apps, and it takes commands without asking.
  await studio.call("setPreferences", [{ computerUse: true }]);
  await studio.call("nodeSetup", [{ name: "Studio" }]);
  await studio.call("nodeSetWholeComputer", [true]);
  await studio.call("nodeSetExecMode", ["full"]);
  await signIn(studio, "Studio");
  const [id] = await until("the computer in the directory", () => service.hosts.size && [...service.hosts.keys()]);

  const file = join(studio.root, "home", "plan.txt");
  const steps = [
    ["list_node_hosts", { host: id }],
    ["node_exec", { host: id, argv: ["/bin/echo", "garden"] }],
    ["node_write_file", { host: id, project: "@computer", path: file, content: "Water the roses.\n" }],
    ["node_read_file", { host: id, project: "@computer", path: file }],
  ];
  const answered = [];
  const model = await startModel((text, body) => {
    if (/Reply with the title/.test(text)) return "A title";
    const last = resultOf(body);
    if (last !== null) answered.push(last);
    const step = steps[answered.length];
    if (!step) return "All of it is done.";
    const tool = body.tools.find((one) => one.function.name.endsWith(step[0]));
    if (!tool) return "There is no " + step[0];
    return { tools: [{ name: tool.function.name, arguments: step[1] }] };
  });
  t.after(() => model.close());

  const cloud = await asks({ env });
  t.after(() => cloud.stop());
  await signIn(cloud, "Cloud");
  await cloud.call("providerConfigure", ["openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192 }] }]);
  await cloud.call("setModel", ["global", null, { provider: "openai-api", model: MODEL }]);
  await cloud.call("setPreferences", [{ approval: "all", toolLoading: "always" }]);
  const { client, parts } = await phone(cloud);
  t.after(() => client.stop());
  await client.call("addBot", { name: "Ada", role: "Helper", instructions: "Be brief.", color: "blue" });
  const bot = await until("the bot", () => parts.bots?.find((one) => one.name === "Ada"));
  const made = await client.call("createChat", bot.id);
  const chat = made.id ?? made;
  await client.call("send", chat, "Use the Studio");
  await until("the end of the turn", () => parts.runs?.find((one) => one.chatId === chat && !["Working", "Queued"].includes(one.status)));
  const said = (await client.call("link.messages", chat, 1e6, 20)).messages;
  const reply = said.findLast((message) => message.role === "assistant" && !message.interim)?.text;
  assert.equal(reply, "All of it is done.", JSON.stringify([answered, said]).slice(0, 3000));
  assert.match(answered[0], /system\.run/);
  assert.match(answered[0], /computer\.act/, "what it offers");
  assert.match(answered[1], /garden/);
  assert.ok(existsSync(file) && readFileSync(file, "utf8") === "Water the roses.\n", "the file: " + answered[2]);
  assert.match(answered[3], /Water the roses/);
  for (const host of [studio, cloud]) assert.doesNotMatch(host.log(), /panicked/);
}

test("a bot on a JavaScript host uses this computer", { timeout: 240000 }, (t) => use(t, startJs, startRust));
test("a bot here uses a computer on the JavaScript host", { timeout: 240000 }, (t) => use(t, startRust, startJs));
test("a bot here uses another computer like this one", { timeout: 240000 }, (t) => use(t, startRust, startRust));
