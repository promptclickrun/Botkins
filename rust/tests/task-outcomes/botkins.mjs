// Exercise the actual host and the paired client transport. All accounts,
// settings and files are disposable. No physical screen is inferred here.
import { glob, readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { phone, startRust } from "../parity/lib.mjs";
import { witness } from "./warm.mjs";
import { charges } from "./ledger.mjs";
import { effort, model } from "./fixture.mjs";

// Only read the fresh, offline host's own diagnostic file. Never copy chat
// content, opaque IDs, tool payloads or the raw timing file into the result.
async function diagnostics(host, run, requireTiming) {
  for await (const file of glob("**/spans/turn-timing-*.jsonl", { cwd: host.root, exclude: ["**/node_modules/**"] })) {
    for (const line of (await readFile(resolve(host.root, file), "utf8")).trim().split("\n")) {
      if (!line) continue;
      const row = JSON.parse(line);
      if (row.run !== run.id) continue;
      if (!row.outcome) return null;
      const { proposal, transport, tools, segments, hostCommitUs, hostEndUs, busyUs, unfinished, reopened, verifiedUs, afterEvidence, sends } =
        row.outcome;
      const { objective } = row.outcome;
      const block = charges([objective], [{ type: "native", objective, id: row.run, outcome: row.outcome }]).get(objective);
      return {
        accounting: {
          attempts: block.attempts,
          accepted: block.accepted,
          workers: block.workers,
          unknownPrices: block.unknownPrices,
          unknownUsage: block.unknownUsage,
          tokens: block.unknownUsage === 0 ? block.tokens : null,
          equivalentUsd: block.unknownPrices === 0 ? block.knownUsd : null,
        },
        tools,
        segments,
        busyUs,
        hostCommitUs,
        hostEndUs,
        unfinished,
        reopened,
        verifiedUs,
        afterEvidence,
        attempts: transport?.attempts,
        accepted: transport?.accepted,
        unknownUsage: transport?.unknownUsage,
        unknownPrice: transport?.unknownPrice,
        setup: sends?.map((s) => s.setup ?? null),
        purposes: transport?.rows?.map((a) => a.purpose),
        proposal: proposal
          ? { atUs: proposal.atUs, laterGenerations: proposal.laterGenerations, laterTools: proposal.laterTools, delivered: proposal.delivered }
          : null,
      };
    }
  }
  if (requireTiming) throw Error("Missing host timing record");
  return null;
}

export async function runHost(harness, job, server, debug, session) {
  // A warm block can retain one installation and transport. Never share
  // provider configuration, chats or grants between arms.
  if (session && (job.display || job.checkArtifact)) throw Error("Warm probes use the paired phone only");
  const key = JSON.stringify([harness, job.switches, server.url, dirname(job.folder)]);
  if (session?.host && session.key !== key) throw Error("Warm block changed");
  const control = harness === "control";
  const program = control ? process.env.OUTCOMES_CONTROL : process.env.OUTCOMES_BOTKINS;
  if (control && !program) throw Error("Set OUTCOMES_CONTROL to the frozen botkins-host executable");
  const started = performance.now();
  const host =
    session?.host ??
    (await startRust({
      program: program && resolve(program),
      env: {
        BOTKINS_FOLDERS_HOME: dirname(job.folder),
        BOTKINS_PROVIDERS: "openai-api",
        BOTKINS_EXPERIMENTS: control ? "" : (job.switches ?? process.env.BOTKINS_EXPERIMENTS ?? ""),
      },
    }));
  let p = session?.phone,
    bot = session?.bot,
    surface;
  const choice = { provider: "openai-api", model, reasoningEffort: effort };
  if (session) Object.assign(session, { host, key });
  try {
    const call = (name, ...args) => p.client.call(name, ...args);
    if (!p) {
      p = await phone(host, undefined, undefined, (parts, change) => {
        surface?.receive(parts, change);
        session?.receive?.(parts);
      });
      if (session) session.phone = p;
      await host.call("setPreferences", [{ aiSharing: "allow", onboarded: true, approval: "all" }]);
      const api = job.responses ? "responses" : "completions";
      await call("providerConfigure", "openai-api", {
        baseUrl: server.url,
        api,
        models: [{ id: model, ...(job.responses && { api }), contextWindow: 200000, maxOutput: 8192, efforts: ["low", "medium", "high", effort] }],
      });
      await call("setModel", "global", null, choice);
      await call("addBot", { name: "Benchmark bot", role: "Assistant", instructions: "Follow the user's instructions." });
      bot = await p.until(() => p.parts.bots?.find((item) => item.name === "Benchmark bot")?.id, "fixture bot");
      await call("setBotLearning", bot, { on: false });
      if (job.prepare) await job.prepare({ call, bot, p, host });
      if (session) session.bot = bot;
    }
    const id = await call("createChat", bot);
    await call("renameChat", id, job.title ?? "Repository check");
    if (!job.prepare) {
      const project = await call("createProject", { name: "Fixture", folder: job.folder });
      await call("setChatProject", id, project, "default", job.folder);
    }
    await call("setModel", "chat", id, choice);
    p.client.watch([id]);
    await p.until(() => Array.isArray(p.parts["chat:" + id]?.messages), "chat page");
    surface = await job.display?.({ id, bot, call, host });
    const before = session?.cpuClock?.();
    const start = performance.now();
    const capture = session && witness(session, id, start);
    if (surface) await surface.submit(job.prompt);
    else await call("send", id, job.prompt);
    const answered = new Set();
    const prompts = new Set();
    const run = await p.until(
      async () => {
        if (job.onPrompt) {
          for (const card of p.parts.live?.requests ?? []) {
            if (card.chatId !== id || prompts.has(card.id)) continue;
            prompts.add(card.id);
            await job.onPrompt({ card, chat:id, call });
          }
        }
        if (job.onAsk || job.answerAsk)
          for (const ask of p.parts.asks ?? []) {
            if (ask.chatId !== id || answered.has(ask.id)) continue;
            answered.add(ask.id);
            try {
              const reply = job.answerAsk ? await job.answerAsk(ask) : { ok: true, result: await job.onAsk(ask) };
              await call("link.device.answer", ask.id, reply);
            } catch (error) {
              if (job.answerError?.(ask, error)) continue;
              if (debug) console.error(error);
              await call("link.device.answer", ask.id, { ok: false, error: "This source is unavailable." });
            }
          }
        return p.parts.runs?.find((r) => r.chatId === id && !["Working", "Queued", "Needs you"].includes(r.status));
      },
      "finished run",
      job.synthesize ? 330000 : 60000,
    );
    const messages = (await call("link.messages", id, 1000000, 200)).messages;
    const spoken = messages.filter((m) => m.role === "assistant" && m.runId === run.id);
    const finals = spoken.filter((m) => m.interim !== true);
    const text = finals
      .map((m) => m.text)
      .join("\n")
      .trim();
    const end = performance.now();
    if (debug) console.error(harness, run.status, run.detail?.slice(-200), text.slice(-250), host.log().slice(-300));
    if (capture) session.timing = await capture(p, run, finals, start - started);
    if (before) session.cpu = session.cpuClock().map((at, i) => at - before[i]);
    const client = await surface?.finish({ run, finals });
    const artifact = await job.checkArtifact?.({
      run,
      messages,
      finals,
      surface,
      async reconnect() {
        const pairing = p.pairing;
        p.client.stop();
        p = await phone(host, undefined, pairing);
        p.client.watch([id]);
        await p.until(
          () => p.parts["chat:" + id]?.messages?.some((m) => m.runId === run.id && m.role === "assistant" && !m.interim),
          "reconnected answer",
        );
        const messages = (await call("link.messages", id, 1000000, 200)).messages;
        return {
          messages,
          watched: p.parts["chat:" + id],
          earlier: (from) => call("link.messages", id, from, 60),
          runs: p.parts.runs.filter((r) => r.chatId === id).map((r) => ({ ...r, steps: r.steps ?? [] })),
          finals: messages.filter((m) => m.role === "assistant" && m.runId === run.id && m.interim !== true),
        };
      },
    });
    const trace = before || job.switches?.split(",").includes("trace") ? await diagnostics(host, run, !!before) : null;
    if (debug && job.switches?.includes("trace")) console.error("diagnostics", JSON.stringify(trace));
    return {
      start,
      end,
      trace,
      client,
      artifact,
      finals: finals.length,
      interim: spoken.length - finals.length,
      setup: start - started,
      text,
      code: Number(run.status !== "Completed"),
      timedOut: false,
    };
  } finally {
    try {
      if (!session) p?.client.stop();
      await surface?.dispose();
      if (debug && !server.requests.length) console.error(host.log().slice(-600));
    } finally {
      if (!session) await host.stop();
    }
  }
}
