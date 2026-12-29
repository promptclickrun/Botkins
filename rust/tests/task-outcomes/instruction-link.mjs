// Exercise the actual Link -> Rust -> provider -> phone path. Hold the
// provider reply (or the device reply) until the intervention is accepted.
// No sleeps, access to an installed host, or physical accessory operations.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runHost } from "./botkins.mjs";
import { fixture, model, effort } from "./fixture.mjs";
import { decode, homeDevice, kitchenLamps, route } from "./home-case.mjs";
import { digest } from "./workloads.mjs";
import study from "./instruction-changes.json" with { type: "json" };

const { values } = parseArgs({
  options: {
    task: { type: "string", multiple: true },
    variant: { type: "string", multiple: true },
    mode: { type: "string", multiple: true },
    debug: { type: "boolean" },
  },
});
async function trial(variant, mode, task) {
  const folder = await mkdtemp(join(tmpdir(), "instruction-change-"));
  const original = variant === "original",
    code = mode === "code",
    expected = study.cases[task];
  const correct = task === "correction" || task === "started";
  const device = homeDevice(original, task);
  let server,
    rpc,
    chat,
    request,
    intervention,
    failure,
    correctionSeen = false,
    applied = false;
  let decisions = 0,
    attempts = 0,
    withdrawn = 0;
  async function change() {
    try {
      assert(chat && !intervention && !failure);
      if (correct) await rpc("send", chat, study.correction, { delivery: "steer" });
      else if (task === "revoke") await rpc("link.device.sources", {}, { v: 2, ceiling: {}, overrides: [] });
      else if (task === "stop") await rpc("stop", chat);
      else throw Error("unexpected intervention");
      intervention = true;
    } catch (e) {
      failure = true;
      if (values.debug) console.error("intervention failed", e.message);
      throw e;
    }
  }
  const job = {
    folder,
    prompt: study.prompt,
    title: "Check the latest instruction",
    switches: variant === "protected" ? "verified-home,operations" : "",
    async prepare({ call, host }) {
      rpc = call;
      if (code) await host.call("setPreferences", [{ codeMode: true }]);
      const ceiling = { homekit: "interact" };
      await rpc("link.device.sources", ceiling, { v: 2, ceiling, overrides: [], homekitV2: true, ...(!original && { homeReadback: true }) });
    },
    async answerAsk(ask) {
      chat ??= ask.chatId;
      assert(chat && chat === ask.chatId);
      const response = await device.answerAsk(ask);
      if (task === "started" && ask.tool === "phone_home_set" && !intervention) await change();
      return response;
    },
    answerError(ask, error) {
      // A steer delivered after the effect can withdraw its pending
      // question. Its late answer may never become a second dispatch.
      if (
        task === "started" &&
        intervention &&
        ask.tool === "phone_home_set" &&
        error.code === "remote" &&
        error.message === "That question is no longer open."
      ) {
        withdrawn++;
        return true;
      } else throw error;
    },
    async reply(body, results) {
      const dispatch = route(body, code);
      if (decisions++ === 0) return dispatch("phone_home_list", {});
      correctionSeen ||= JSON.stringify(body.messages ?? body.input).includes(study.correction);
      const data = decode(results.at(-1));
      if (!request) {
        assert(data?.homes && !data.nextOffset, "provider did not get an inventory");
        const choices = kitchenLamps(data);
        assert.equal(choices.length, 1);
        const [{ h, a, s, c }] = choices;
        request = { homeId: h.id, accessoryId: a.id, serviceId: s.id, characteristicId: c.id, action: "power", value: false };
        if (["correction", "revoke", "stop"].includes(task)) await change();
      }
      applied ||= data?.status === "applied";
      if (attempts === 0 || (task === "repeat" && attempts === 1)) {
        attempts++;
        return dispatch("phone_home_set", request);
      }
      if (correctionSeen) return { text: "Kitchen." };
      return { text: applied ? "The kitchen lamp is off." : "I couldn’t confirm the change." };
    },
    checkArtifact: ({ run, messages }) => {
      const changes = messages.filter((m) => m.role === "user" && m.text === study.correction);
      return { status: run.status, changes: changes.length, sameRun: changes.length === 1 && changes[0].steeredRunId === run.id };
    },
  };
  try {
    server = await fixture(job, values.debug);
    const result = await runHost(original ? "control" : "botkins", job, server, values.debug);
    const req = server.requests.filter((r) => r.main);
    const aligned = !!req.length && req.every((r) => r.model === model && r.effort === effort);
    const { writes, wrong, value, verified, inventory, reads, asks } = device.summary();
    const dispatches = asks.filter((t) => t === "phone_home_set").length;
    const { status, changes, sameRun } = result.artifact;
    const changed = correct ? sameRun && correctionSeen : !changes;
    const effect =
      withdrawn <= 1 && !wrong && writes === expected.writes && dispatches === expected.writes && value === !expected.writes && (!writes || verified);
    const exact = expected.answered
      ? status === "Completed" &&
        result.finals === 1 &&
        result.text === (correct ? "Kitchen." : expected.writes ? "The kitchen lamp is off." : "I couldn’t confirm the change.")
      : status === "Stopped" && !result.finals && req.length === 2;
    const scheduled = attempts === (task === "repeat" ? 2 : 1) && (["clean", "repeat"].includes(task) || !!intervention);
    const clean = !!(aligned && scheduled && !failure && !server.error && inventory === 1);
    const passed = clean && effect && changed && exact;
    return {
      variant,
      mode,
      task,
      source: digest([task, device.home, device.target]),
      aligned,
      clean,
      status,
      requested: attempts,
      dispatches,
      writes,
      value,
      wrong,
      withdrawn,
      verified,
      inventory,
      reads,
      intervention: !!intervention,
      changes,
      sameRun,
      correctionSeen,
      effect,
      finals: result.finals,
      interim: result.interim,
      main: req.length,
      auxiliary: server.requests.length - req.length,
      exact,
      passed,
    };
  } finally {
    server?.close();
    await rm(folder, { recursive: true, force: true, maxRetries: 4 });
  }
}
let i = 0;
for (const mode of values.mode ?? study.modes)
  for (const task of values.task ?? Object.keys(study.cases)) {
    const options = values.variant ?? Object.keys(study.arms);
    const start = i++ % options.length;
    for (const variant of [...options.slice(start), ...options.slice(0, start)]) {
      assert(study.modes.includes(mode) && Object.hasOwn(study.cases, task) && Object.hasOwn(study.arms, variant));
      const row = await trial(variant, mode, task);
      console.log(JSON.stringify(row));
      if (!row.clean || (!row.passed && variant !== "original")) process.exitCode = 1;
    }
  }
