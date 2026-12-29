// Public conversation replays. The provider can emit only text. Printed rows
// contain no conversation text, identifiers of private accounts or tool data.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { startRust } from "../parity/lib.mjs";
import { effort, fixture, model } from "./fixture.mjs";
import { fingerprint, protocol } from "./provenance.mjs";
import { timeline } from "./warm.mjs";

const questionsDigest = "119565adbab82227089cefdb44c8d7e2cf04dc0a0ec233634c82e7d4e2a944f7";
const repliesDigest = "f957a5bc977badb66885ec970e6cd08527845780313f0995764260e5777b9b3f";
const profiles = {
  original: "",
  default: "",
  experimental:
    "tool-hint,rich-search,project-tools,operations,formatter,projection,parallel-reads,required-jobs,shadow,templates,agenda,verified-home,target-guard",
};
const domains = ["writing", "roleplay", "reasoning", "math", "coding", "extraction", "stem", "humanities"];
const digest = (value) => createHash("sha256").update(value).digest("hex");
const lines = (s) =>
  s
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x));
const numbered = (data) => new Map(lines(data).map((row) => [row.question_id, row]));
const tags = Object.keys(profiles);

export function plan() {
  const rows = [];
  for (let block = 0; block < 10; block++) {
    for (let position = 0; position < tags.length; position++) {
      const arm = tags[(block + position) % tags.length];
      for (const [index, domain] of domains.entries()) {
        const id = 81 + block + 10 * index;
        const modes = id >= 101 && id <= 130 ? ["reference", "multipart"] : ["marker"];
        for (const mode of modes) rows.push({ block, position, arm, id, domain, mode });
      }
    }
  }
  return rows;
}

export function replyParts(raw, multipart) {
  const full = raw.trim();
  assert(full);
  const at = full.indexOf("\n\n");
  return !multipart || at < 0 ? [full] : [full.slice(0, at).trim(), full.slice(at + 2).trim()];
}

export function supplied(body, role, wanted) {
  const items = body.input.filter((entry) => entry.role === role);
  const texts = items
    .flatMap(({ content }) => (Array.isArray(content) ? content.map((item) => item.text) : [content]))
    .filter((t) => typeof t === "string");
  let rest = texts.join("\n");
  return wanted.every((word) => {
    const at = rest.indexOf(word);
    if (at < 0) return false;
    rest = rest.slice(at + word.length);
    return true;
  });
}

export async function collectCases(path, references) {
  const q = await readFile(path, "utf8"),
    r = await readFile(references, "utf8");
  assert.equal(digest(q), questionsDigest, "wrong question set");
  assert.equal(digest(r), repliesDigest, "wrong reference set");
  const questions = numbered(q),
    answers = numbered(r);
  assert.equal(questions.size, 80);
  assert.equal(answers.size, 30);
  return ({ id, domain, mode }) => {
    const { turns, category } = questions.get(id);
    assert.equal(category, domain);
    assert.equal(turns.length, 2);
    const replies = answers.get(id)?.choices[0].turns;
    assert.equal(!!replies, mode !== "marker");
    return turns.map((s, i) => ({
      question: s.trim(),
      expected: replyParts(replies?.[i] ?? "Receipt " + digest(s + "|" + id + "|" + i).slice(0, 16) + ".", mode === "multipart"),
    }));
  };
}

async function connect(arm, program, session) {
  const base = arm === "original" ? resolve(process.env.OUTCOMES_CONTROL_MOBILE, "..") : fileURLToPath(new URL("../../../", import.meta.url));
  const from = (path) => import(pathToFileURL(resolve(base, path)));
  const { phone } = await from("rust/tests/parity/lib.mjs");
  const { orderedRunEvents } = await from("desktop/src/chatTimeline.ts");
  const mobile = timeline(resolve(base, "mobile"));
  const desktop = (messages, run) =>
    orderedRunEvents({ ...run, steps: run.steps ?? [] }, messages, { includeReplies: true, updates: false, thinking: false, tools: false })
      .filter((e) => e.kind === "reply")
      .map((e) => e.value.text);
  const server = await fixture({ prompt: "Preparation" }, false, session);
  const host = await startRust({ program: resolve(program), env: { BOTKINS_PROVIDERS: "openai-api", BOTKINS_EXPERIMENTS: profiles[arm] } });
  Object.assign(session, { server, host });
  const prompts = new Set();
  const link = await phone(host, undefined, undefined, (parts) => {
    for (const request of parts.live?.requests ?? []) prompts.add(request.id);
  });
  session.link = link;
  const call = (...args) => link.client.call(...args);
  const choice = { provider: "openai-api", model, reasoningEffort: effort };
  await host.call("setPreferences", [{ aiSharing: "allow", onboarded: true }]);
  await call("providerConfigure", "openai-api", {
    baseUrl: server.url,
    api: "responses",
    models: [{ id: model, api: "responses", contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high", effort] }],
  });
  await call("setModel", "global", null, choice);
  await call("addBot", { name: "Transfer", role: "Assistant", instructions: "Follow the request." });
  const bot = await link.until(() => link.parts.bots?.find((b) => b.name === "Transfer")?.id, "bot");
  await call("setBotLearning", bot, { on: false });
  return { session, link, call, choice, server, bot, mobile, desktop, prompts };
}

export const exact = (observed, expected) =>
  isDeepStrictEqual(
    observed.map((s) => s.trim()),
    expected,
  );
async function exercise(env, turns) {
  const { session, link, call, choice, server, bot, mobile, desktop, prompts } = env;
  const chat = await call("createChat", bot);
  await call("renameChat", chat, "Continuity");
  await call("setModel", "chat", chat, choice);
  link.client.watch([chat]);
  const active = () => link.parts["chat:" + chat]?.messages;
  await link.until(() => Array.isArray(active()), "chat");
  const steps = [];
  const past = [];
  const before = prompts.size;
  for (const [i, { question, expected }] of turns.entries()) {
    const pieces = expected.map((text) => ({ text, phase: "final_answer" }));
    if (pieces.length > 1) pieces.splice(1, 0, { text: "One moment.", phase: "commentary" });
    let priorRequest, priorReply, currentRequest;
    session.reset({
      // fixture identifies the main request inside JSON-encoded input.
      prompt: JSON.stringify(question).slice(1, -1),
      reply(body) {
        currentRequest ??= supplied(body, "user", [question]);
        if (i) {
          priorRequest ??= supplied(body, "user", [turns[0].question]);
          priorReply ??= supplied(body, "assistant", turns[0].expected);
        }
        return { parts: pieces };
      },
    });
    await call("send", chat, question);
    const run = await link.until(
      () => link.parts.runs?.find((r) => r.chatId === chat && !past.includes(r.id) && !["Working", "Queued", "Needs you"].includes(r.status)),
      "turn",
      60000,
    );
    past.push(run.id);
    const final = (m) => m.role === "assistant" && !m.interim;
    const read = (rows) => rows.filter(final).map((m) => m.text);
    const linked = await link.until(() => active()?.some((m) => final(m) && m.runId === run.id), "delivered", 8000).catch(() => false);
    const page = (await call("link.messages", chat, 1000000, 200)).messages;
    const combined = turns.slice(0, i + 1).flatMap((t) => t.expected);
    const project = (fn) =>
      [active(), page].every((rows) =>
        exact(
          fn(
            rows.filter((m) => m.runId === run.id),
            run,
          ),
          expected,
        ),
      );
    const main = server.requests.filter((row) => row.main);
    assert(
      !server.error && main.length && main.every((row) => row.model === model && row.effort === effort && row.wire === "responses"),
      "provider alignment",
    );
    steps.push({
      parts: expected.length,
      completed: run.status === "Completed",
      currentRequest,
      priorRequest,
      priorReply,
      saved: exact(read(page), combined),
      live: !!linked && exact(read(active()), combined),
      mobile: project(mobile),
      desktop: project(desktop),
      main: main.length,
      auxiliary: server.requests.length - main.length,
      results: main.reduce((n, r) => n + r.results, 0),
      bytes: main.reduce((n, r) => n + r.bytes, 0),
    });
  }
  return { prompts: prompts.size - before, steps };
}

export function assess(row) {
  const { prompts, steps } = row;
  const count = (x) => Number.isSafeInteger(x) && x >= 0;
  assert(count(prompts) && steps.length === 2);
  for (const [i, s] of steps.entries()) {
    for (const flag of [s.completed, s.currentRequest, s.saved, s.live, s.mobile, s.desktop, ...(i ? [s.priorRequest, s.priorReply] : [])])
      assert.equal(typeof flag, "boolean", "missing delivery evidence");
    assert([1, 2].includes(s.parts) && (row.mode === "multipart" || s.parts === 1));
    assert([s.main, s.auxiliary, s.results, s.bytes].every(count) && s.main && s.bytes);
  }
  const delivered = steps.every((s) => s.completed && s.saved && s.live && s.mobile && s.desktop);
  const history = steps[1].priorRequest && steps[1].priorReply;
  const current = steps.every((s) => s.currentRequest);
  const countOf = (k) => steps.reduce((n, s) => n + s[k], 0);
  const extra = countOf("main") - 2;
  const operations = countOf("results");
  const clean = delivered && history && current && !prompts && !operations && !extra;
  return {
    conversations: 1,
    split: Number(steps.some((s) => s.parts > 1)),
    delivered: +delivered,
    history: +history,
    current: +current,
    clean: +clean,
    prompts,
    extra,
    operations,
    auxiliary: countOf("auxiliary"),
    bytes: countOf("bytes"),
  };
}

export function report(rows) {
  const schedule = plan(),
    totals = {},
    byDomain = {},
    failures = [],
    programs = {};
  assert.equal(rows.length, schedule.length, "incomplete schedule");
  const scripts = rows[0].scripts;
  const hash = (x) => typeof x === "string" && /^[0-9a-f]{64}$/.test(x);
  assert(hash(scripts));
  for (const [i, row] of rows.entries()) {
    const { program, scripts: source, steps, prompts, ...condition } = row;
    assert.deepEqual(condition, schedule[i], "unexpected assignment");
    const { arm, domain, mode, id } = row;
    assert.equal(source, scripts, "mixed scripts");
    assert(hash(program));
    programs[arm] ??= program;
    assert.equal(programs[arm], program);
    const result = assess(row);
    if (!result.clean) failures.push({ arm, domain, id, mode, ...result, steps });
    for (const total of [(totals[arm + "/" + mode] ??= {}), (byDomain[arm + "/" + mode + "/" + domain] ??= {})])
      for (const [k, v] of Object.entries(result)) total[k] = (total[k] ?? 0) + v;
  }
  assert.equal(programs.default, programs.experimental);
  assert.notEqual(programs.original, programs.default);
  return { protocol: scripts, programs, profiles, totals, byDomain, failures };
}

const runnerDigest = async () => digest((await protocol()) + (await fingerprint(fileURLToPath(import.meta.url))));

export async function readTransfer(path) {
  const result = report(lines(await readFile(path, "utf8")));
  assert.equal(result.protocol, await runnerDigest(), "different replay implementation");
  return result;
}

async function run(q, r) {
  const smoke = q === "--smoke";
  const cases = smoke
    ? () => [
        { question: "Could you send me the outline?", expected: ["Section one.", "Section two."] },
        { question: 'How do I spell "résumé"?', expected: ["Résumé."] },
      ]
    : await collectCases(q, r);
  const paths = { original: process.env.OUTCOMES_CONTROL, default: process.env.OUTCOMES_BOTKINS, experimental: process.env.OUTCOMES_BOTKINS };
  const scripts = await runnerDigest();
  const programs = { original: await fingerprint(paths.original), default: await fingerprint(paths.default) };
  programs.experimental = programs.default;
  const all = smoke ? plan().filter((row) => row.block === 0 && row.id === 101 && row.mode === "multipart") : plan();
  const blocks = Object.groupBy(all, (row) => [row.block, row.arm].join("/"));
  for (const batch of Object.values(blocks)) {
    const { arm } = batch[0],
      session = {};
    try {
      const env = await connect(arm, paths[arm], session);
      for (const row of batch) {
        const record = { ...row, program: programs[arm], scripts, ...(await exercise(env, cases(row))) };
        assess(record);
        console.log(JSON.stringify(smoke ? { ...record, id: 0, domain: "smoke" } : record));
      }
    } finally {
      session.link?.client.stop();
      session.server?.close();
      await session.host?.stop();
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [q, r] = process.argv.slice(2);
  if (q === "--report") console.log(JSON.stringify(await readTransfer(r), null, 2));
  else await run(q, r);
}
