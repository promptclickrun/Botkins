// Golden cases for team-isolation.mjs (desktop/desktop): who is isolated, what a message may carry, and the turn
// that runs in a container. The container is a fake `docker` (tests/fake-docker.mjs) that records its arguments
// and plays the real runner or a misbehaving one.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as I from "../../../../../desktop/desktop/team-isolation.mjs";
import { recorder, clone, resetRefs, share, intern, refs } from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fake = join(here, "..", "fake-docker.mjs");

// ── The checks ───────────────────────────────────────────────────────────────────────────────────

const team = {
  roles: [
    { id: "r_iso", name: "Isolated", isolated: true, perms: { agents: ["view", "chat"], chats: ["view", "create"] }, bots: "all" },
    { id: "r_ok", name: "Ok", perms: { agents: ["view", "chat"], chats: ["view", "create"] }, bots: "all" },
    { id: "r_view", name: "View", perms: { agents: ["view"], chats: ["view", "create"] }, bots: "all" },
    { id: "r_hidden", name: "Hidden", isolated: 1, perms: { agents: ["view", "chat"], chats: ["view"] }, bots: ["b_other"] },
  ],
  groups: [{ id: "g_iso", roleId: "r_iso" }, { id: "g_ok", roleId: "r_ok" }, { id: "g_view", roleId: "r_view" }, { id: "g_hidden", roleId: "r_hidden" }],
  members: [{ id: "m_iso", groupId: "g_iso" }, { id: "m_ok", groupId: "g_ok" }, { id: "m_view", groupId: "g_view" }, { id: "m_hidden", groupId: "g_hidden" }, { id: "m_none", groupId: "g_gone" }],
  chats: { c1: ["m_ok"], c2: ["m_ok", "m_iso"], c3: ["m_iso"], c4: "m_iso", c5: [], c6: ["owner", "m_view"], c7: ["m_hidden"] },
};
const chats = [undefined, null, {}, { id: "c1", botId: "b1", createdBy: "owner" }, { id: "c1", botId: "b1", createdBy: "m_ok" }, { id: "c1", botId: "b1", createdBy: "m_iso" }, { id: "c2", botId: "b1" }, { id: "c3", botId: "b1", createdBy: "m_ok" }, { id: "c4", botId: "b1" },
  { id: "c5", botId: "b1", isolated: true }, { id: "c5", botId: "b1", isolated: "yes" }, { id: "c6", botId: "b1", createdBy: "owner" }, { id: "c7", botId: "b1" }, { id: "c9", botId: "b1", createdBy: "m_gone" }, { id: "c1", botId: "b1", createdBy: "m_none" }, { id: "c1", botId: "b1", createdBy: 5 }];
const writers = [undefined, null, "", "owner", "m_ok", "m_iso", "m_none", "m_gone", "m_hidden", 5];
const teams = [undefined, null, team, { ...team, chats: undefined }, { ...team, roles: [] }, {}];

function inputWorld(world) {
  return {
    ...(world.team !== undefined && { teamOf: () => world.team }),
    ...(world.invited && { peopleOf: () => true, chatPeople: () => ({ invited: world.invited }) }),
    linkedTeam: world.linked === true, active: new Set(world.active ? [world.chatId] : []),
  };
}
const registry = {
  isolatedChat: (t, chat, writer) => I.isolatedChat(t, chat, writer),
  isolatedInput: (world, chat, text, options) => { I.isolatedInput(inputWorld({ ...world, chatId: chat?.id }), chat, text, options); return chat ?? null; },
};

function inputCases() {
  const r = recorder(registry);
  share("isolationTeam", team);
  for (const t of teams) for (const chat of chats) for (const writer of writers) r.add("isolatedChat", [t, chat, writer]);
  const plain = { id: "c1", botId: "b1", createdBy: "m_ok" };
  const mine = { id: "c3", botId: "b1", createdBy: "m_iso" };
  const options = (extra = {}) => ({ author: { memberId: "m_ok" }, ...extra });
  const bad = [{ attachments: [1] }, { attachments: [] }, { mentions: ["x"] }, { mentions: "x" }, { agent: "a" }, { agent: "" }, { scheduleId: 0 }, { scheduleId: null }, { scheduleId: "s" }, { workflowRunId: "w" }, { delivery: "interrupt" }, { delivery: "queue" }, {}];
  const texts = ["hi", "/cmd", "  /cmd", "\n\t/x", "a/b", "", 5, null, undefined, { a: 1 }];
  for (const world of [{ team }, { team, linked: true }, { team, invited: ["m_ok", "m_iso"], linked: true }, { team, invited: [] }, {}, { linked: true }, { team: null, linked: true }, { team, active: true }, { team, active: true, linked: true }]) {
    for (const chat of [plain, mine, { ...mine, id: "c2" }, { id: "c2", botId: "b1", createdBy: "m_ok" }, { id: "c4" }, { id: "c6", createdBy: "owner" }, { id: "c7", createdBy: "m_hidden" }, { ...mine, isolated: true }, undefined]) {
      for (const author of [options(), options({ author: { memberId: "m_iso" } }), options({ author: { memberId: "owner" } }), options({ author: { memberId: "m_view" } }), options({ author: { memberId: "m_none" } }), options({ author: {} }), { author: null }, {}]) r.add("isolatedInput", [world, chat, "hi", author]);
    }
  }
  for (const world of [{ team }, { team, active: true }]) for (const chat of [mine, { ...mine, botIds: ["b2"] }, { ...mine, botIds: [] }, { ...mine, projectChat: true }, { ...mine, channel: "x" }, { ...mine, hostDispatch: true }, { ...mine, helper: true }, { ...mine, schedules: [{}] }, { ...mine, schedules: [] }]) for (const extra of bad) for (const text of texts) r.add("isolatedInput", [world, clone(chat), text, { author: { memberId: "m_iso" }, ...extra }]);
  return r.cases;
}

// ── The turn ─────────────────────────────────────────────────────────────────────────────────────

/** A fake docker in a folder of its own, for one mode. */
function station(mode) {
  const dir = mkdtempSync(join(tmpdir(), "bk-iso-"));
  const log = join(dir, "args.jsonl");
  writeFileSync(log, "");
  const script = join(dir, "docker");
  writeFileSync(script, `#!/bin/sh\nFAKE_ARGS='${log}' FAKE_MODE='${mode}' exec '${process.execPath}' '${fake}' "$@"\n`, { mode: 0o755 });
  return { dir, log, script };
}
const calls = (log) => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line).map((arg) => arg.replace(/botkins-turn-[0-9a-f-]{36}/g, "botkins-turn-ID")));
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function turn(scenario) {
  const { mode = "real", infer = { reply: "Hello" }, abort, name = "Pip", turns = [{ role: "user", text: "hi" }] } = scenario;
  const home = station(mode);
  const old = process.env.PATH;
  process.env.PATH = scenario.missing ? "/nonexistent" : home.dir + ":" + old;
  const controller = new AbortController();
  if (abort === "start") controller.abort();
  if (abort === "late") setTimeout(() => controller.abort(), 400);
  const inferred = [];
  let answer;
  try {
    const text = await I.runIsolated({
      name, turns, signal: controller.signal,
      infer: async (messages, signal) => {
        inferred.push(messages);
        if (infer.throw) throw new Error(infer.throw);
        if (abort === "infer") { setTimeout(() => controller.abort(), 20); await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))); }
        if (infer.wait) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
        return infer.reply;
      },
    });
    answer = { v: text };
  } catch (error) { answer = { e: error.message }; }
  await pause(700);
  process.env.PATH = old;
  return { answer, inferred, calls: calls(home.log) };
}

const turnScenarios = () => {
  const long = (n) => "x".repeat(n);
  return [
    { label: "ok" }, { label: "ok, long reply", infer: { reply: "r".repeat(3000) } }, { label: "unicode", name: "Pïp 😀", turns: [{ role: "user", text: "é😀\u0000\n\"q\"" }, { role: "assistant", text: "ok" }], infer: { reply: "Héllo 😀" } },
    { label: "no turns", turns: [] }, { label: "reply is spaces", infer: { reply: "   " } }, { label: "reply is empty", infer: { reply: "" } },
    { label: "budget", turns: [{ role: "user", text: long(30000) }, { role: "assistant", text: long(30000) }, { role: "user", text: long(30000) }] },
    { label: "budget, old turns dropped", turns: Array.from({ length: 5 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", text: String(i).repeat(20000) })) },
    { label: "inference fails", infer: { throw: "boom" } },
    { label: "docker is missing", missing: true }, { label: "stopped before it starts", abort: "start" }, { label: "stopped while the model answers", abort: "infer" }, { label: "stopped while waiting", mode: "hang", abort: "late" },
    { label: "garbage", mode: "garbage" }, { label: "speaks first", mode: "early" }, { label: "exits", mode: "exit" }, { label: "speaks twice", mode: "double", infer: { wait: true }, abort: "late" },
    { label: "null while pending", mode: "doublenull", infer: { wait: true }, abort: "late" }, { label: "garbage while pending", mode: "doublegarbage", infer: { wait: true }, abort: "late" }, { label: "bad reply", mode: "badreply" },
  ];
};

async function turnCases() {
  const out = [];
  for (const scenario of turnScenarios()) out.push({ scenario, ...(await turn(scenario)) });
  return out;
}

// ── The reply ────────────────────────────────────────────────────────────────────────────────────

async function reply(scenario) {
  const { chat, bot = { name: "Pip" }, choice = { provider: "openrouter", model: "m1" }, known = ["openrouter", "foundry", "openai-api", "claude"], enabled = ["openrouter", "foundry", "openai-api", "claude"], connection = { baseUrl: "https://api.example/v1", headers: { authorization: "Bearer k" } }, answers = [{ ok: true, json: { choices: [{ message: { content: "Hi there" } }] } }], noModel } = scenario;
  const home = station("real");
  const old = process.env.PATH;
  process.env.PATH = home.dir + ":" + old;
  const fetched = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    fetched.push({ url: String(url), method: init.method, redirect: init.redirect, headers: init.headers, body: init.body });
    const next = answers[Math.min(fetched.length, answers.length) - 1];
    if (next === "throw") throw new Error("offline");
    return { ok: next.ok, json: async () => { if (next.badJson) throw new Error("no json"); return next.json; } };
  };
  const providers = Object.fromEntries(known.map((id) => [id, { connection: () => connection }]));
  const ws = { effectiveModel: () => (noModel ? undefined : choice), providers: { get: (id) => providers[id], enabled: () => enabled.filter((id) => providers[id]).map((id) => providers[id]) } };
  let answer;
  const task = { opened() {} };
  try { answer = { v: await I.isolatedReply(ws, clone(chat), bot, task) }; } catch (error) { answer = { e: error.message }; }
  globalThis.fetch = realFetch;
  await pause(300);
  process.env.PATH = old;
  return { answer, fetched, ran: calls(home.log).filter((call) => call[0] === "run").length };
}

async function replyCases() {
  const msgs = (n) => Array.from({ length: n }, (_, i) => ({ role: i % 3 === 2 ? "assistant" : "user", text: "m" + i }));
  const chat = { id: "c1", messages: [{ role: "user", text: "Hello" }, { role: "assistant", text: "Hi" }, { role: "system", text: "no" }, { role: "user", text: 5 }, { role: "user" }, { role: "assistant", text: "x".repeat(40000) }, { role: "user", text: "Bye" }] };
  const set = [
    { label: "ok", chat }, { label: "many messages", chat: { id: "c1", messages: msgs(40) } }, { label: "no messages", chat: { id: "c1", messages: [] } },     { label: "bot without name", chat, bot: {} }, { label: "other provider", chat, choice: { provider: "claude", model: "m" } }, { label: "no model", chat, choice: { provider: "foundry" } }, { label: "no choice", chat, noModel: true }, { label: "not enabled", chat, enabled: ["foundry"] }, { label: "unknown provider", chat, known: [] },
    { label: "no connection", chat, connection: null }, { label: "query and headers", chat, choice: { provider: "foundry", model: "gpt" }, connection: { baseUrl: "https://f.example/openai///", query: { "api-version": "2024-06-01", "x y": "a b&c", é: "ü" }, headers: { "api-key": "k", "content-type": "text/plain", accept: "x" } } },
    { label: "base has a query", chat, connection: { baseUrl: "https://f.example/v1?api-version=1&z=2", query: { "api-version": "3" }, headers: {} } },
    { label: "repeated query", chat, connection: { baseUrl: "https://f.example/v1", query: { a: "1" }, headers: { "content-type": "x" } } },
    { label: "bad base", chat, connection: { baseUrl: "not a url", headers: {} } }, { label: "not ok", chat, answers: [{ ok: false, json: {} }] }, { label: "network", chat, answers: ["throw"] }, { label: "bad json", chat, answers: [{ ok: true, badJson: true }] },
    { label: "no choices", chat, answers: [{ ok: true, json: {} }] }, { label: "empty choices", chat, answers: [{ ok: true, json: { choices: [] } }] }, { label: "reply spaces", chat, answers: [{ ok: true, json: { choices: [{ message: { content: " \n " } }] } }] }, { label: "reply object", chat, answers: [{ ok: true, json: { choices: [{ message: { content: { a: 1 } } }] } }] },
    { label: "long reply", chat, answers: [{ ok: true, json: { choices: [{ message: { content: "a".repeat(130000) } }] } }] }, { label: "second choice", chat, answers: [{ ok: true, json: { choices: [{ message: {} }, { message: { content: "x" } }] } }] }, { label: "null json", chat, answers: [{ ok: true, json: null }] },
  ];
  const out = [];
  for (const scenario of set) out.push({ scenario, ...(await reply(scenario)) });
  return out;
}

export async function generate() {
  resetRefs();
  const checks = inputCases();
  const turns = await turnCases();
  const replies = await replyCases();
  return { checks, turns: intern(turns), replies: intern(replies), image: I.RUNNER_IMAGE };
}
export { refs };
