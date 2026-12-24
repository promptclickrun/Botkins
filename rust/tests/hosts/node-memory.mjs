// How much memory a computer needs while a bot on another one runs command after command on it. Run by hand:
//
//   node node-memory.mjs [--commands 300] [--bytes 20000] [--by-kind]
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { phone, startRust } from "../parity/lib.mjs";
import { MODEL, resultOf, startModel } from "../parity/model.mjs";
import { startProfileService } from "./profile-service.mjs";

const option = (name, or) => Number(process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : or);
const [COMMANDS, BYTES] = [option("--commands", 300), option("--bytes", 20000)];
const service = await startProfileService();
const env = { BOTKINS_PROFILE_ORIGIN: service.origin };
const studio = await startRust({ env });
const cloud = await startRust({ env });
let failed;
try {
  await studio.call("nodeSetup", [{ name: "Studio" }]);
  await studio.call("nodeSetWholeComputer", [true]);
  await studio.call("nodeSetExecMode", ["full"]);
  for (const [host, name] of [[studio, "Studio"], [cloud, "Cloud"]]) (await host.call("profileStart", [name]), await host.call("profileFinish"));
  while (!service.hosts.size) await sleep(100);
  const [id] = [...service.hosts.keys()];
  const pid = studio.pid("workspace");
  const footprint = () => {
    const said = execFileSync("/usr/bin/footprint", [String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return ["phys_footprint:", "phys_footprint_peak:"].map((name) => new RegExp(name + "\\s+(\\S+ \\S+)").exec(said)?.[1]).join(", peak ");
  };
  const cpu = () => execFileSync("/bin/ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
  let count = 0;
  const model = await startModel((text, body) => {
    if (/Reply with the title/.test(text)) return "A title";
    if (resultOf(body) !== null) count++;
    if (count % 50 === 0) console.log(String(count).padStart(5), "commands:", footprint(), "| cpu", cpu());
    if (count >= COMMANDS) return "Done.";
    const tool = body.tools.find((one) => one.function.name.endsWith("node_exec"));
    return { tools: [{ name: tool.function.name, arguments: { host: id, argv: ["/bin/sh", "-c", `echo ${count}; head -c ${BYTES} /dev/zero | tr '\\0' x`] } }] };
  });
  await cloud.call("providerConfigure", ["openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 10000000, maxOutput: 8192 }] }]);
  await cloud.call("setModel", ["global", null, { provider: "openai-api", model: MODEL }]);
  await cloud.call("setPreferences", [{ approval: "all", toolLoading: "always" }]);
  const { client, parts, until } = await phone(cloud);
  await client.call("addBot", { name: "Ada", role: "Helper", instructions: "Be brief.", color: "blue" });
  const bot = await until(() => parts.bots?.find((one) => one.name === "Ada"), "the bot");
  const made = await client.call("createChat", bot.id);
  const chat = made.id ?? made;
  console.log("before:", footprint());
  await client.call("send", chat, "Use the Studio");
  await until(() => parts.runs?.find((one) => one.chatId === chat && !["Working", "Queued"].includes(one.status)), "the end of the turn", 30 * 60000);
  await sleep(20000);
  console.log("20 s later:", footprint(), "| cpu", cpu());
  if (process.argv.includes("--by-kind")) console.log(execFileSync("/usr/bin/footprint", [String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n").slice(3, 16).join("\n"));
  const db = new DatabaseSync(join(studio.root, "data/workspace.db"), { readOnly: true });
  console.log("kept of the commands:", db.prepare("SELECT length(value) AS n FROM kv WHERE key = 'nodeHost'").get()?.n, "bytes");
  db.close();
  client.stop();
  await model.close();
} catch (error) {
  failed = error;
} finally {
  await cloud.stop();
  await studio.stop();
  service.close();
}
if (failed) throw failed;
process.exit(0);
