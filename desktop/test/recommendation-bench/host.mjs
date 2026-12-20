// Offline adapter for the actual Proactive entry points. Only the workspace
// shell, source account, model and delivery target are synthetic. No real
// profile directory, network, client, trace file or scheduler is opened.
import { randomUUID } from "node:crypto";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { Matters } from "../../desktop/improvement/matters.mjs";
import { Proactive } from "../../desktop/proactive.mjs";
import { decisionContext } from "../../desktop/proactive-context.mjs";
import { digest, proposalsFrom } from "../../desktop/proactive-learning.mjs";
import { PROACTIVE_SHAPE } from "../../desktop/proactive-settings.mjs";
import { isSilent } from "../../desktop/routines.mjs";
import { authorized } from "./context.mjs";
import { offline } from "./policy.mjs";
import { meter, runPaired, tools } from "./replay.mjs";

const absent = fileURLToPath(new URL(`./absent-${randomUUID()}`, import.meta.url));
const json = JSON.stringify;
const bytes = value => Buffer.byteLength(json(value));
const tokens = value => Math.ceil(bytes(value) / 4);
const byTime = (a, b) => b.at - a.at || a.runId.localeCompare(b.runId);
export const selector = id => id.startsWith("compact12-") ? "compact12" : id;

// The three layout contrasts have no production selector. Vary just the
// presentation of compact12 in the harness. Never send an unknown selector
// (which would silently measure lines8), or rank these controls for rollout.
function layout(v, prompt, ws, check) {
  if (selector(v.id) === v.id) return prompt;
  const blocks = prompt.split("\n\n");
  if (!v.unique) {
    const bot = ws.bot();
    const { outcomes } = decisionContext(ws, bot, check, ws.proactive.gate(bot.id));
    const at = blocks.findIndex(b => b.startsWith("Recent outcomes."));
    if (outcomes.length) blocks.splice(at < 0 ? blocks.length - 1 : at, Number(at >= 0),
      `Recent outcomes.\n${json(outcomes.slice(0, 12))}`);
  }
  if (!v.stable) {
    const clock = blocks.findIndex(b => b.includes("Current time:"));
    if (clock < 0) throw Error("Host clock missing");
    blocks.unshift(blocks.splice(clock, 1)[0]);
  }
  return blocks.join("\n\n");
}

function host(c, v) {
  const bot = { id: c.bot, name: "Fixture", role: "assistant", instructions: "" };
  const chat = { id: "routine", botId: bot.id, messages: [], schedules: [{ proactive: true, routine: true }] };
  const rows = c.source.filter(r => authorized(c, r)).map(({ person, bot, ...row }) => row);
  const requests = rows.filter(r => r.state === "open").map(r => ({ id: r.matter, title: r.matter,
    kind: "question", chatId: "target", time: c.now - 3600_000 }));
  const config = { enabled: true, setUp: true, people: { owner: { on: true } }, watch: ["requests"], sweepHours: 1 };
  const ws = {
    dir: absent, active: new Map(), bot: () => bot, save() {}, scrubOutput: s => s,
    state: { bots: [bot], chats: [chat, { id: "target", botId: bot.id, messages: [] }], board: [],
      settings: { continuityParts: "off", timezones: { home: "UTC" }, proactive: { enabled: true, bots: { [bot.id]: config } } },
      proactive: { shape: PROACTIVE_SHAPE, bots: {} } },
    interactions: { snapshot: () => requests }, teamOf: () => ({}), inChat: id => id === "target",
    chatPeople: () => ({ invited: [] }), memory: { entries: () => [] },
    mcpApps: { prepare: async () => ({}), tools: () => [] },
    policyFor: (_bot, _chat, _run, _task, name) => name === "readOpen" ? "always" : "off",
  };
  // Rehydrate a deterministic identity. The target event uses the real private
  // store. Background receipts are ordinary proactive sends, not watches.
  const store = ws.matters = new Matters(ws, { version: 1, hostId: "synthetic", identities: [
    { matterId: c.matter, at: 1, eventKey: c.matter, evidenceKey: "fixture" },
  ] });
  const p = ws.proactive = new Proactive(ws, undefined, v.baseline ? undefined : selector(v.id));
  if ((p.recommendations?.variant ?? "lines8") !== selector(v.id)) throw Error("Unsupported host layout");
  const gate = p.gate(c.bot, c.person);
  gate.chatId = chat.id;
  const work = store.ownerWork();
  function deliver(row) {
    const { person, bot, at, runId, matter, revision, fact, action, again, outcome, said, reason } = row;
    const scope = p.gate(bot, person);
    scope.log.unshift({ at, runId, outcome, said, reason });
    if (outcome !== "alerted") return;
    const alert = { runId, at, chatId: "target" };
    (scope.alerts ??= []).unshift(alert);
    const result = row.result === "resolved" ? "handled" : typeof again === "number" ? "remind" : undefined;
    const receipt = p.recommendations?.insert(bot, person, { ...alert, matter, revision, fact, action, again,
      ...(result && { result, updatedAt: at }) });
    let delivery;
    if (authorized(c, row) && matter === c.matter) {
      delivery = store.recordDelivery(work, { version: 1, hostId: work.hostId, person, botId: bot, matterId: matter,
        deliveryId: runId, sourceRevision: revision, at, status: "delivered", fact, action,
        reAlertWhen: typeof again === "number" ? "agreed reminder" : again }).delivery;
    }
    return [scope.log[0], alert, receipt, delivery];
  }
  // Seed other recipients and bots in their own stores. Do not prefilter the
  // history for the subject. The host has to maintain scope through every read.
  for (const row of c.log.filter(r => r.at <= c.now).sort(byTime).reverse()) deliver(row);
  for (const [, , scope] of p.gates()) if (scope.alerts) scope.alerts = scope.alerts.slice(0, 30);
  if (c.keyed) {
    const item = rows.find(r => r.state === "open");
    gate.learning = { history: [{ key: "fact-" + digest(json([item.matter, item.revision])) }] };
  }
  function intervene(event) {
    if (event.outcome === "alerted") return deliver(event);
    // A member cannot resolve the owner's receipt, even with the same key.
    const target = c.log.filter(r => r.outcome === "alerted" && r.at <= event.at && r.bot === event.bot &&
      r.person === event.person && r.matter === event.matter).sort(byTime)[0];
    if (!target) throw Error("Missing response target");
    const answer = store.resolve(event.person === "owner" ? work : { ...work, principal: { kind: "member" } },
      target.runId, { resolutionId: "reply", at: event.at, outcome: "handled", summary: event.result });
    if (!!answer.applied !== authorized(c, event)) throw Error("Wrong response scope");
    if (answer.applied) return [answer.resolution];
  }
  return { ws, p, chat, bot, rows, gate, intervene };
}

async function round(c, v, backend, cache, trial) {
  mock.timers.setTime(c.now);
  const { ws, p, chat, bot, rows, gate, intervene } = host(c, v);
  const { stats, ask, finish } = meter(c, backend, cache, trial);
  const check = p.wake(bot.id, "manual", c.now, c.person);
  if (!check?.sweep || !p.refreshEvidence(bot.id, check)) throw Error(`Missing wake: ${c.id}`);
  const run = { id: `check-${c.matter}`, proactive: true, chatId: chat.id, time: c.now };
  const task = { run };
  ws.active.set(chat.id, task);
  const localTools = [{ name: "readOpen", sourceMeta: { operation: "readOpen", connector: "fixture", readOnly: true },
    handler() {
      stats.toolCalls++;
      if (c.failRead && stats.toolCalls === 1) return { error: "transient" };
      return { rows };
    } }];
  const [read] = await p.sourceTools(bot, chat, run, task, check, { localTools });
  const prompt = layout(v, p.prompt(bot.id, check), ws, check);
  const history = prompt.split("\n\n").filter(s => /^(You already told|Recent outcomes\.|Latest matching)/.test(s));
  const early = history.find(s => s.startsWith("Latest matching"));
  stats.planningLookupTokens = early ? tokens(early) : 0;
  stats.retrievalTokens = stats.planningLookupTokens;
  if (p.recommendations) stats.retrievals++; // Planning, including a miss or a covered record.
  const request = { tools, prompt, turns: [] };
  const accountWrite = (start, payload) => {
    if (!payload) return;
    stats.writes++;
    stats.writeBytes += bytes(payload.filter(Boolean));
    stats.writeMs += performance.now() - start;
  };
  let plan = await ask("plan", request);
  for (const e of c.events.toSorted((a, b) => a.at - b.at)) if (e.at > c.now && e.at <= c.now + 2) {
    mock.timers.setTime(e.at);
    accountWrite(performance.now(), intervene(e));
  }
  mock.timers.setTime(c.now + 2);
  for (;;) {
    if (plan.tool !== read.name) throw Error("Unexpected source plan");
    const output = await read.handler({ matter: plan.matter, knownRevision: plan.knownRevision });
    request.turns.push(plan, output);
    stats.toolTokens += tokens(output);
    if (!output.error) {
      if (typeof output !== "string" || !check.live?.length) throw Error("Unverified read");
      if (p.recommendations) stats.retrievals++;
      const comparison = output.split("\n\n").find(s => s.startsWith("Latest matching"));
      stats.sourceLookupTokens = comparison ? tokens(comparison) : 0;
      stats.retrievalTokens += stats.sourceLookupTokens;
      break;
    }
    if (stats.retries++) throw Error("Synthetic source did not recover");
    plan = await ask("retry", request);
  }
  const proposals = proposalsFrom(json(await ask("decision", request)));
  if (p.sourceFollowUp(chat, check, proposals) || await p.refreshSources(chat, check, proposals)) {
    throw Error(`Unexpected unmetered continuation: ${c.id}`);
  }
  ws.upkeep = { enabledFor: () => true, resolveModel: () => backend.model,
    async runPassModel(_, packet) {
      const repair = !!JSON.parse(packet.prompt).repairs;
      if (repair) stats.repairs++;
      return { text: json(await ask(repair ? "repair" : "audit", packet)) };
    } };
  const text = await p.decide(chat, check, proposals);
  if (check.deferred || check.silenced || check.trace.candidates.some(r => r.auditDropped)) throw Error(`Incomplete host decision: ${c.id}`);
  const notify = !isSilent(text) && !p.duplicateAtDelivery(check) && p.deliveryAllowed(bot.id, check);
  Object.assign(run, { finished: Date.now(), status: "Completed", noOutput: !notify });
  if (notify) {
    run.delivery = { to: "chat", chatId: "target" };
    chat.messages.push({ role: "assistant", time: run.finished, runId: run.id, text });
  }
  const start = performance.now();
  p.finished(run, check);
  const receipt = p.recommendations?.receipts(bot.id, c.person).find(r => r.runId === run.id);
  if ((gate.log[0]?.outcome === "alerted") !== notify || !!receipt !== (notify && !v.baseline)) throw Error("Receipt mismatch");
  if (notify) accountWrite(start, [gate.log[0], gate.alerts[0], receipt]);
  return { path: "host", selector: p.recommendations?.variant ?? "lines8", ...finish(notify, Buffer.byteLength(history.join("\n\n"))) };
}

// Standalone CLI or isolated node:test worker only. Date follows the fixture;
// performance.now() stays real. Always restore the clock, including on failure.
export async function runHost(cases, repeats = 3, backend = offline) {
  mock.timers.enable({ apis: ["Date"], now: 1 });
  try { return await runPaired(cases, repeats, backend, round, "host/"); }
  finally { mock.timers.reset(); }
}
