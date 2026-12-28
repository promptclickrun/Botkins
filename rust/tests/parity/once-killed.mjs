// A one-time routine whose host is killed while it runs: it is never done twice.
//
// Each host is killed, with everything it started, at another moment: around the time the routine is due, right after its
// command took effect, and while its reply is written. It is started again, left alone over later looks at the schedule, and
// started once more. The routine has one run, and its command took effect once. That run goes on after the kill when all
// its calls had their results, which the bot is given again. With a call whose end nobody saw it ends as interrupted.
//
// A command in the background has a receipt, which is no result. That is so for one the bot put there itself, and for one
// that a steer moved there (in a chat: a routine takes no messages while it works). Killed while it runs, the run ends as
// interrupted and names it. Killed after its end, the run goes on and the command isn't done again. The message that steered
// is never lost: it is in the run that read it, or it has one run of its own after the restart, for which the bot is asked
// exactly once.
//
//   node once-killed.mjs [--bin-ready]        AT=<hosts at a time>  ONLY=<words of the moments to run>  TIMES=<each>
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { buildRust, startRust } from "./lib.mjs";
import { MODEL, startModel } from "./model.mjs";

if (!process.argv.includes("--bin-ready")) buildRust();
const AT = Number(process.env.AT ?? 10);
const undisturbed = { name: "not killed until it was over", over: true, ms: 0 };
const due = (ms) => ({ name: `${ms} ms after it was due`, ms });
const effect = (ms) => ({ name: `${ms} ms after its command took effect`, effect: true, ms, status: ["Interrupted"] });
const reply = (ms) => ({ name: `${ms} ms after its reply began`, reply: true, ms });
const retry = { ...reply(400), name: "400 ms after its reply began, then a provider retry with a new call id", retry: true, status: ["Completed"] };
const STEER = "Use the short report.";
const JOBS = { moved: "a command that a steer moved to the background", own: "a command that the bot put in the background" };
const running = (job, ms) => ({ name: `${ms} ms after the bot went on beside ${JOBS[job]}`, job, beside: true, ms, seconds: 60, status: ["Interrupted"] });
const ended = (job, ms) => ({ name: `${ms} ms into the reply to the end of ${JOBS[job]}`, job, reply: true, ms, seconds: 4, status: ms ? ["Completed"] : ["Completed", "Interrupted"] });
const moments = [undisturbed, due(-50), due(0), due(10), due(25), due(50), due(100), due(200), due(400), due(800), effect(0), effect(5), effect(20), effect(60), effect(250), effect(1000), reply(0), reply(50), reply(400), retry,
  ...Object.keys(JOBS).flatMap((job) => [running(job, 0), running(job, 100), running(job, 1500), ended(job, 0), ended(job, 400)])].filter((moment) => moment.name.includes(process.env.ONLY ?? "")).flatMap((moment) => Array(Number(process.env.TIMES ?? 1)).fill(moment));
assert.ok(moments.length, "No interruption matched the requested moments.");

async function trial(moment, at) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "bk-once-")));
  const file = join(root, "effects");
  let replying = 0, beside = 0, asked = 0, read = 0;
  const results = [];
  let requests = 0;
  const words = (body) => JSON.stringify(body.messages.map((message) => message.content));
  const model = await startModel((text, body) => {
    // The host asks for more than the routine: a title, and a minute after a start a review that quotes the routine's words.
    if (/Reply with the title/.test(text)) return "Once";
    if (moment.job && /Send the parcel\./.test(words(body)) && !/^Date: /.test(text)) {
      asked += 1;
      if (words(body).includes(STEER)) read += 1;
      if (words(body).includes("result=8123")) return (replying ||= Date.now()), { text: "The parcel is on its way to the person who asked for it, and nothing else is left to do today.", pace: 60 };
      if (body.messages.some((message) => message.role === "tool")) return (beside ||= Date.now()), "Noted. I am waiting for the command to finish.";
      const shell = body.tools?.map((tool) => tool.function.name).find((name) => /shell$/.test(name));
      const command = `echo sent >> ${JSON.stringify(file)}; sleep ${moment.seconds}; echo result=$((8000+123))`;
      return { tools: [{ name: shell, arguments: { command, ...(moment.job === "own" && { background: true }) } }] };
    }
    if (!/^(?!Date: )[^]*Send the parcel\./.test(text)) return "Nothing to add.";
    // A turn that goes on after the kill has the command and its result from before, and the bot goes by that. Without them
    // it would do it again.
    const result = body.messages.findLast((message) => message.role === "tool" && JSON.stringify(message.content).includes("ok"));
    if (result) {
      results.push(result.tool_call_id);
      // Once, challenge the recovery guard. Despite having just seen the result again, ask for
      // exactly the same command, under the fresh call id the model issues on each request.
      if (!moment.retry || results.length !== 2) return (replying ||= Date.now()), { text: "The parcel is on its way to the person who asked for it, and nothing else is left to do today.", pace: 60 };
    }
    requests += 1;
    const shell = body.tools?.map((tool) => tool.function.name).find((name) => /shell$/.test(name));
    return { tools: [{ name: shell, arguments: { command: `echo sent >> ${JSON.stringify(file)}; sleep 1.5; echo ok` } }] };
  });
  const effects = () => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0);
  let host;
  try {
    host = await startRust({ folder: root });
    await host.call("setPreferences", [{ aiSharing: "allow", onboarded: true, approval: "all" }]);
    await host.call("providerConfigure", ["openai-api", { baseUrl: model.baseUrl, api: "completions", models: [{ id: MODEL, contextWindow: 200000, maxOutput: 8192, efforts: ["low"] }] }]);
    await host.call("setModel", ["global", null, { provider: "openai-api", model: MODEL }]);
    await host.call("addBot", [{ name: "Robin", role: "Helper", instructions: "Do what is asked.", color: "blue" }]);
    const bot = (await host.call("snapshot")).bots.find((one) => one.name === "Robin").id;
    const [date, time] = new Date(at).toISOString().split("T");
    const made = moment.job === "moved" ? await host.call("createChat", [bot]) : await host.call("createRoutine", [{ botId: bot, name: "Once", prompt: "Send the parcel.", cadence: { kind: "once", date, time: time.slice(0, 5) }, timezone: "UTC", deliver: { to: "none" } }]);
    const chat = made?.id ?? made?.chatId ?? made;
    assert.ok(Date.now() < at - 200, "the host was ready in time");
    if (moment.job === "moved") await host.call("send", [chat, "Send the parcel."]);
    const until = async (check) => {
      for (const end = at + 30000; !check(); await sleep(1)) {
        if (Date.now() >= end) assert.fail(moment.name + ": it never came to that " + JSON.stringify({ effects: effects(), asked, read, beside, replying }));
      }
    };
    if (moment.job === "moved") {
      await until(effects);
      await host.call("send", [chat, STEER, { delivery: "steer" }]);
    }
    // A background receipt may reach the model just before the command's first write.
    if (moment.beside) await until(() => beside && effects());
    else if (moment.effect) await until(effects);
    else if (moment.reply) await until(() => replying);
    else if (moment.over) await sleep(at - Date.now() + 9000);
    else await sleep(at + moment.ms - Date.now());
    if (moment.effect || moment.reply || moment.beside) await sleep(moment.ms);
    await host.kill();
    const before = effects(), heard = asked;
    const rows = (table) => {
      const db = new DatabaseSync(join(root, "data/workspace.db"), { readOnly: true });
      const found = db.prepare(`SELECT data FROM ${table} WHERE chat_id = ?`).all(chat).map((row) => JSON.parse(row.data));
      db.close();
      return found;
    };
    const saved = () => rows("runs");
    // Two later looks at the schedule: it is looked at when the clock's next minute has something due, and at every start.
    host = await startRust({ folder: root });
    await sleep(moment.job === "moved" ? 8000 : 65000);
    // A steer that wasn't noted as read yet is answered after the restart, in a run of its own.
    const isAdded = (run) => moment.job === "moved" && run.title === STEER;
    const steers = () => rows("messages").filter((message) => message.role === "user" && message.text === STEER);
    /** Whether the message is in the chat, and with the run it was meant for or in one that is over. */
    const placed = () => moment.job !== "moved" || steers().some((message) => message.steeredRunId || saved().some((run) => isAdded(run) && run.status !== "Working"));
    // A computer that is busy with ten hosts takes its time.
    const quiet = async () => {
      for (const end = Date.now() + 60000; !placed() || saved().some((run) => run.status === "Working"); await sleep(500))
        assert.ok(Date.now() < end, moment.name + ": it doesn't come to rest: " + JSON.stringify([steers(), saved().map((run) => [run.title, run.status])]));
    };
    await quiet();
    const after = saved().filter((run) => !isAdded(run));
    await host.kill();
    host = await startRust({ folder: root });
    await sleep(8000);
    await quiet();
    const [last, added] = [saved().filter((run) => !isAdded(run)), saved().filter(isAdded)];
    const told = { moment: moment.name, effects: [before, effects()], runs: last.map((run) => run.status), detail: last.map((run) => run.detail || undefined).filter(Boolean) };
    const messages = steers();
    if (moment.job) Object.assign(told, { "asked again": asked - heard, "answered after it": added.map((run) => run.status) });
    if (moment.job === "moved") Object.assign(told, { message: messages.map((message) => (message.steeredRunId ? "in the run" : "in one of its own")), read });
    if (moment.retry) Object.assign(told, { requests, results });
    console.log(JSON.stringify(told));
    // While the command runs nothing goes on by itself, and the run names the command.
    const stays = !moment.beside && !moment.effect || (told.detail[0]?.includes("echo sent") && (moment.effect || told.runs[0] === "Interrupted"));
    // The bot is asked once for a run that goes on, and once for a message that has its own.
    const askedOnce = !moment.job || asked - heard === (told.runs[0] === "Completed" ? 1 : 0) + added.length;
    const kept = moment.job !== "moved" || (messages.length === 1 && read > 0 && added.length === (messages[0].steeredRunId ? 0 : 1) && added.every((run) => run.status === "Completed"));
    const asExpected = !moment.status || (moment.status.includes(told.runs[0]) && stays && askedOnce && kept);
    const replayed = !moment.retry || (requests === 2 && results.length === 3 && results.every(Boolean) && results[1] !== results[2]);
    // Killing around the due time can interrupt a command before its first write.
    const once = moment.effect || moment.reply || moment.beside || moment.over ? before === 1 && effects() === 1 : effects() <= 1;
    return { ...told, ok: once && last.length === 1 && after.length === 1 && asExpected && replayed };
  } finally {
    await model.close();
    await host?.stop();
    rmSync(root, { recursive: true, force: true });
  }
}

const all = [];
for (let first = 0; first < moments.length; first += AT) {
  // Long enough for each host to start and be told of its routine.
  const at = Math.ceil((Date.now() + 25000) / 60000) * 60000;
  all.push(...(await Promise.allSettled(moments.slice(first, first + AT).map((moment) => trial(moment, at)))));
}
const bad = all.filter((one) => one.status === "rejected" || !one.value.ok).map((one) => one.reason?.message ?? JSON.stringify(one.value));
console.log(bad.length ? "FAILED\n" + bad.join("\n") : `passed: ${all.length} hosts were killed, and none did it twice`);
process.exit(bad.length ? 1 : 0);
