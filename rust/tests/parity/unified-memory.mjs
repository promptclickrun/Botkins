// How much memory a host needs to show another computer's chats beside its own (the unified view), at rest and while
// that computer is busy. Run by hand:
//
//   node unified-memory.mjs [--chats 1850] [--runs 4000] [--seconds 60]
//
// The other computer is a host of its own with that many chats. One of them is renamed three times a second.
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { hostFor, startRust } from "./lib.mjs";
import { startModel } from "./model.mjs";

const option = (name, or) => Number(process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : or);
const [CHATS, RUNS, SECONDS] = [option("--chats", 1850), option("--runs", 4000), option("--seconds", 60)];
const folder = realpathSync(mkdtempSync(join(tmpdir(), "bk-busy-")));
const model = await startModel(() => "Fine.");
let other = await startRust({ folder });
{
  const h = await hostFor(other, model);
  const bot = await h.raw("addBot", { name: "Robin", role: "Assistant", instructions: "Help." });
  await h.until(() => h.parts.bots?.some((one) => one.id === bot), "the bot");
  const made = await h.raw("createChat", bot);
  await h.turn(made?.id ?? made, "Hello.");
  h.client.stop();
  await other.stop();
}
const db = new DatabaseSync(join(folder, "data/workspace.db"));
const chat = db.prepare("SELECT * FROM chats WHERE json_extract(data, '$.main') IS NULL LIMIT 1").get();
const run = db.prepare("SELECT * FROM runs LIMIT 1").get();
const messages = db.prepare("SELECT * FROM messages WHERE chat_id = ?").all(chat.id);
const words = (n, of) => Array.from({ length: of }, (_, at) => ["garden", "plan", "review", "ship", "Monday", "notes", "release"][(n * 7 + at) % 7]).join(" ");
const add = (table, row) => db.prepare(`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));
db.exec("BEGIN");
for (let n = 0; n < CHATS; n++) {
  const id = "chat-" + n;
  add("chats", { ...chat, id, sort_order: chat.sort_order + 1 + n, data: JSON.stringify({ ...JSON.parse(chat.data), id, title: "Chat " + n + " " + words(n, 6), time: chat.created_at + n }) });
  for (const message of messages) add("messages", { ...message, chat_id: id, data: JSON.stringify({ ...JSON.parse(message.data), runId: "run-" + n, text: words(n, 40) }) });
}
for (let n = 0; n < RUNS; n++) {
  const [id, chatId] = ["run-" + n, "chat-" + (n % CHATS)];
  add("runs", { ...run, id, chat_id: chatId, sort_order: run.sort_order + 1 + n, data: JSON.stringify({ ...JSON.parse(run.data), id, chatId, title: words(n, 12), detail: "" }) });
}
db.exec("COMMIT");
db.close();

other = await startRust({ folder });
const here = await startRust();
const pid = here.pid("workspace");
const footprint = () => {
  const said = execFileSync("/usr/bin/footprint", [String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return ["phys_footprint:", "phys_footprint_peak:"].map((name) => new RegExp(name + "\\s+(\\S+ \\S+)").exec(said)?.[1]).join(", peak ");
};
const cpu = () => execFileSync("/bin/ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
console.log("alone:", footprint());
const { pairing } = await other.call("startPhonePairing");
await here.call("pairRemoteHost", [{ address: "127.0.0.1:" + other.port, code: pairing.code }]);
await here.call("setUnifiedHosts", [true]);
await sleep(12000);
console.log("with", CHATS, "chats and", RUNS, "runs of another computer:", footprint(), "| cpu", cpu());
for (let second = 0; second < SECONDS; second++) {
  for (let n = 0; n < 3; n++) {
    await other.call("renameChat", ["chat-" + ((second * 3 + n) % CHATS), "Renamed " + second + "." + n]);
    await sleep(120);
  }
  if (second % 15 === 14) console.log("  after", second + 1, "busy seconds:", footprint(), "| cpu", cpu());
}
await sleep(20000);
console.log("20 s later:", footprint(), "| cpu", cpu());
await here.stop();
await other.stop();
await model.close();
rmSync(folder, { recursive: true, force: true });
process.exit(0);
