// One real run of the Windows package under Wine. The host starts from the unzipped package and is told nothing about
// where its files are. A phone pairs, sends a message and is answered by a scripted model on this computer. The host
// stops, starts again on the same data, shows the chat and answers in it.
//
//   BOTKINS_TEST_WINE=<wine> BOTKINS_TEST_HOST=<unzipped>/resources/host/botkins-host.exe \
//   BOTKINS_TEST_WINE_ENGINE=<opencode.exe> node wine-package.mjs
//
// The engine is put in the data folder beforehand, so nothing is downloaded.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hostFor, phone, startRust, winpath } from "./lib.mjs";
import { startModel } from "./model.mjs";

assert.ok(process.env.BOTKINS_TEST_WINE && process.env.BOTKINS_TEST_HOST, "Set BOTKINS_TEST_WINE and BOTKINS_TEST_HOST.");
const folder = realpathSync(mkdtempSync(join(tmpdir(), "bk-package-")));
const running = () => spawnSync("/bin/ps", ["-axo", "command="], { encoding: "utf8" }).stdout.split("\n").filter((line) => line.includes("--root " + winpath(folder) + " ")).length;
const say = (what) => console.log("ok  " + what);
const texts = (messages) => JSON.stringify(messages);
let asked = 0;
let host, model;
/** `stop`, and the processes are gone by themselves: nothing is ended by force. */
async function stopped() {
  await host.ctl("stop");
  for (let tries = 0; running() && tries < 200; tries++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(running(), 0, "processes of the host are left after `stop`");
  await host.stop();
}
try {
  host = await startRust({ folder });
  say("the packaged host started (" + running() + " processes)");
  model = await startModel((text) => (/title/i.test(text) ? "A greeting" : "Answer " + ++asked + " of the scripted model."), { border: host.border });
  const h = await hostFor(host, model);
  say("a phone paired");
  const built = (await h.raw("skills")).skills.filter((skill) => skill.origin === "built-in").length;
  assert.ok(built > 0, "no bundled skills: the package's own files were not found");
  say(built + " bundled skills found in the package");
  await h.raw("addBot", { name: "Ada", role: "Answers questions", instructions: "You answer questions.", color: "blue" });
  const bot = await h.until(() => h.parts.bots?.find((one) => one.name === "Ada"), "the new bot", 30000);
  const made = await h.raw("createChat", bot.id);
  const chat = made?.id ?? made;
  await h.until(() => h.chat(chat), "the new chat", 30000);
  const first = await h.turn(chat, "First message from the phone.");
  assert.match(texts(first), /Answer 1 of the scripted model\./);
  say("a message was sent and the scripted model's answer came back");
  h.client.stop();
  await stopped();
  say("`stop` left no process");

  host = await startRust({ folder });
  const again = await phone(host, undefined, h.pairing);
  await again.until(() => again.parts.chats?.some((one) => one.id === chat), "the chat after a restart", 30000);
  const read = async () => texts((await again.client.call("link.messages", chat, 1e6, 200)).messages);
  assert.match(await read(), /First message from the phone\.[\s\S]*Answer 1 of the scripted model\./);
  say("after a restart the same phone sees the chat");
  await again.client.call("send", chat, "Second message, after the restart.");
  await again.until(async () => /Answer 2 of the scripted model\./.test(await read()), "the answer after a restart", 60000);
  say("and it answers again");
  again.client.stop();
  await stopped();
  say("`stop` left no process");
} catch (error) {
  console.error("FAILED: " + error.message + "\n" + (host?.log() ?? "").slice(-4000));
  process.exitCode = 1;
} finally {
  await host?.stop().catch(() => {});
  await model?.close();
  if (!process.env.KEEP) rmSync(folder, { recursive: true, force: true });
}
