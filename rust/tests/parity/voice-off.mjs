// "Don't allow" for AI sharing while live voice calls are open, on the Rust host with all its processes. The JavaScript
// host only refuses new calls, so this is no comparison. The provider is a server here.
//
//   node voice-off.mjs [--bin-ready]
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { buildRust, hostFor, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

const OFF = /^AI sharing is off on this computer\./;
const refused = (call) => call.then(() => "it was not refused", (error) => error.message);
if (!process.argv.includes("--bin-ready")) buildRust();

const asked = [];
const provider = createServer((request, response) => {
  asked.push(request.url);
  request.resume().on("end", () => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ value: "ek_made_up", expires_at: 1900000000 })));
});
await new Promise((done) => provider.listen(0, "127.0.0.1", done));
const host = await startRust();
const model = await startModel(() => "Done.", { border: host.border });
try {
  const h = await hostFor(host, model);
  await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Answer the person directly.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Robin"), "the new bot");
  const chats = [];
  for (let i = 0; i < 2; i++) chats.push(await h.raw("createChat", bot.id).then((made) => made?.id ?? made));
  await h.host.call("setPreferences", [{ aiSharing: "allow" }]);
  await h.host.call("setVoice", [{ live: { provider: "openai" }, providers: { openai: { baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1" } } }]);
  await h.host.call("setVoiceKey", ["openai", "sk-made-up-openai"]);

  const own = await h.host.call("startLiveVoice", [chats[0]]);
  const theirs = await h.raw("link.voice.live", { chatId: chats[1], botId: bot.id });
  const line = (id) => h.host.call("liveVoiceTool", [id, "another_tool", {}]);
  assert.match(await refused(line(own.id)), /a tool it doesn't have/, "the window's call is open");
  assert.equal(asked.length, 2);

  const began = Date.now();
  await h.host.call("setPreferences", [{ aiSharing: "deny" }]);
  let said;
  do said = await refused(line(own.id));
  while (!/has ended/.test(said) && Date.now() - began < 10000);
  assert.match(said, /has ended/);
  console.log("the window's call was over after " + (Date.now() - began) + " ms");
  assert.ok(Date.now() - began < 2000);
  assert.match(await refused(h.raw("link.voice.live", { chatId: chats[1], botId: bot.id })), OFF);
  assert.match(await refused(h.host.call("startLiveVoice", [chats[0]])), OFF);
  assert.equal(asked.length, 2, "the provider was asked for nothing more");

  await h.host.call("setPreferences", [{ aiSharing: "allow" }]);
  const again = await h.host.call("startLiveVoice", [chats[0]]);
  assert.match(await refused(line(again.id)), /a tool it doesn't have/);
  assert.ok(theirs.id && own.id !== theirs.id);
  console.log("passed");
} finally {
  await model.close?.();
  await host.stop();
  provider.closeAllConnections();
  provider.close();
}
process.exit(process.exitCode ?? 0);
