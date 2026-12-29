// A real loopback host upgrade. Pair twice on the frozen build. Keep one
// client, upgrade the other and connect a new observer. These are library
// clients and timeline projections, not measurements of physical screens.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { phone, startRust } from "../parity/lib.mjs";
import { fixture, model, effort } from "./fixture.mjs";
import { answers } from "./answer-cases.mjs";
import { timeline } from "./warm.mjs";
import contract from "../../../contracts/answer-delivery.json" with { type: "json" };

const { values } = parseArgs({ options: { debug: { type: "boolean" }, quick: { type: "boolean" } } });
assert(process.env.OUTCOMES_CONTROL && process.env.OUTCOMES_BOTKINS && process.env.OUTCOMES_CONTROL_MOBILE);
const original = resolve(process.env.OUTCOMES_CONTROL_MOBILE, "..");
const candidate = fileURLToPath(new URL("../../../", import.meta.url));
const previous = await import(pathToFileURL(resolve(original, "rust/tests/parity/lib.mjs")));
const libraries = async (base, connect) => {
  const project = timeline(resolve(base, "mobile"));
  const { orderedRunEvents } = await import(pathToFileURL(resolve(base, "desktop/src/chatTimeline.ts")));
  const desktop = (messages, run) =>
    orderedRunEvents({ ...run, steps: run.steps ?? [] }, messages, { includeReplies: true, updates: false, thinking: false, tools: false })
      .filter((e) => e.kind === "reply")
      .map((e) => e.value.text);
  return { connect, project, desktop };
};
const old = await libraries(original, previous.phone),
  current = await libraries(candidate, phone);
const tasks = answers.slice(0, values.quick ? 2 : undefined);

const devices = [
  { name: "legacy", platform: "ios", library: old },
  { name: "upgraded", platform: "android", library: current },
  { name: "new", platform: "ios", library: current },
];
const dir = await mkdtemp(join(tmpdir(), "delivery-upgrade-"));
const session = {};
const job = { prompt: contract.request };
const server = await fixture(job, values.debug, session);
let host, bot;
const choice = { provider: "openai-api", model, reasoningEffort: effort };
const keep = [];
const stopClients = () => {
  for (const device of devices) {
    device.link?.client.stop();
    device.link = undefined;
  }
};
async function reconnect(build, count) {
  stopClients();
  for (const d of devices.slice(0, count)) {
    const { connect } = build === "original" ? old : d.library;
    const paired = !!d.key;
    const target = paired || d === devices[0] ? host : { ...host, url: await host.pair() };
    d.link = await connect(target, { name: "Fixture " + d.name, platform: d.platform }, d.key);
    if (!paired) d.key = d.link.pairing;
  }
}
async function open(build) {
  stopClients();
  if (host) await host.stop();
  host = await startRust({
    folder: dir,
    program: resolve(build === "original" ? process.env.OUTCOMES_CONTROL : process.env.OUTCOMES_BOTKINS),
    env: { BOTKINS_PROVIDERS: "openai-api", BOTKINS_EXPERIMENTS: "" },
  });
  await reconnect(build, build === "original" ? 2 : 3);
}
const displayed = (list, expected) => list.join("\n\n") === expected.join("\n\n");
async function inspect(d, record, stage) {
  const { id, task, build, expected } = record;
  const library = stage === "original" ? old : d.library;
  const { parts, client, until } = d.link;
  const chat = "chat:" + id;
  const run = await until(() => parts.runs?.find((r) => r.chatId === id && r.status !== "Working"), "completed run", 60000);
  const hasReply = (messages) => messages?.some((m) => m.runId === run.id && m.role === "assistant" && !m.interim);
  await until(() => hasReply(parts[chat]?.messages), "answer over live Link", 10000);
  const live = parts[chat].messages;
  const page = (await client.call("link.messages", id, 1000000, 200)).messages;
  const finals = (rows) => rows.filter((m) => m.role === "assistant" && m.runId === run.id && !m.interim);
  const saved = finals(page);
  const visible = (project, rows) => displayed(project(rows, run), expected);
  const mobile = visible(library.project, live) && visible(library.project, page);
  const desktop = visible(library.desktop, live) && visible(library.desktop, page);
  const exact = displayed(
    saved.map((m) => m.text),
    expected,
  );
  const ids = (rows) => finals(rows).map((m) => [m.answerId, m.segmentId, m.text]);
  const identified =
    saved.length === expected.length &&
    (expected.length === 1 ||
      (saved.every((m) => m.answerId && m.answerId === saved[0].answerId && m.segmentId) &&
        new Set(saved.map((m) => m.segmentId)).size === saved.length));
  const stable = JSON.stringify(ids(live)) === JSON.stringify(ids(page)) && (!record.ids || JSON.stringify(record.ids) === JSON.stringify(ids(page)));
  record.ids ??= ids(page);
  const privateData = ["issuedEffects", "objectiveId", "instructionRevision", "retriedRevision", "retryOf"].some((k) => Object.hasOwn(run, k));
  const passed = run.status === "Completed" && (build === "original" || identified) && stable && !privateData && mobile && desktop && exact;
  console.log(
    JSON.stringify({
      build,
      task,
      stage,
      profile: d.name,
      platform: d.platform,
      main: record.main,
      auxiliary: record.auxiliary,
      aligned: record.aligned,
      stable,
      identified,
      privateData,
      finals: saved.length,
      characters: saved.map((m) => m.text?.length),
      mobile,
      desktop,
      exact,
      passed,
    }),
  );
  if ((build === "current" && !passed) || !record.aligned || privateData || !stable) process.exitCode = 1;
}
async function watch(id) {
  for (const d of devices.filter((d) => d.link)) {
    d.link.client.watch([id]);
    await d.link.until(() => Array.isArray(d.link.parts["chat:" + id]?.messages), "watched chat", 30000);
  }
}
async function exercise(build) {
  for (const [task, parts, expected] of tasks) {
    session.reset({ ...job, reply: () => ({ parts }) });
    const active = devices[1].link;
    const call = (...args) => active.client.call(...args);
    const id = await call("createChat", bot);
    await call("renameChat", id, "Delivery check");
    await call("setModel", "chat", id, choice);
    await watch(id);
    await call("send", id, job.prompt);
    await active.until(() => active.parts.runs?.some((r) => r.chatId === id && r.status !== "Working"), "answer", 60000);
    const main = server.requests.filter((r) => r.main);
    const aligned =
      main.length === 1 && main[0].wire === "responses" && main[0].model === model && main[0].effort === effort && !main[0].results && !server.error;
    const record = { build, task, id, expected, main: main.length, auxiliary: server.requests.length - main.length, aligned };
    keep.push(record);
    for (const d of devices.filter((d) => d.link)) await inspect(d, record, build);
  }
}
async function replay(stage, records) {
  const before = server.requests.length;
  for (const record of records) {
    await watch(record.id);
    for (const d of devices) await inspect(d, record, stage);
  }
  assert.equal(server.requests.length, before, "reconnection added a model request");
}
try {
  await open("original");
  const p = devices[1].link;
  await host.call("setPreferences", [{ aiSharing: "allow", onboarded: true, approval: "all" }]);
  await p.client.call("providerConfigure", "openai-api", {
    baseUrl: server.url,
    api: "responses",
    models: [{ id: model, api: "responses", contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high", effort] }],
  });
  await p.client.call("setModel", "global", null, choice);
  await p.client.call("addBot", { name: "Delivery bot", role: "Assistant", instructions: "Follow the request." });
  bot = await p.until(() => p.parts.bots?.find((b) => b.name === "Delivery bot")?.id, "bot");
  await p.client.call("setBotLearning", bot, { on: false });
  await exercise("original");
  await open("current");
  await replay("upgrade", keep);
  await exercise("current");
  await reconnect("current", 3);
  const fresh = keep.filter((r) => r.build === "current");
  await replay("reconnect", fresh);
  await open("current");
  await replay("reload", fresh);
} finally {
  stopClients();
  await host?.stop();
  server.close();
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
