// `botkins telemetry on|off|status` and `botkins ids`: usage and diagnostics, and this computer's Object and Device IDs.
// What is sent, and what never is, is docs/telemetry.md. The running service holds the switch; with no service
// running, the file in the data folder is read and changed directly (desktop/telemetry.mjs).
import { lockedOff, Telemetry } from "../../desktop/telemetry.mjs";
import { loadConfig } from "../../desktop/terminal/config.mjs";
import { usage } from "../output.mjs";

/** The switch through the running service, or straight from the data folder. */
async function telemetryOf(context) {
  if (await context.client.running())
    return { status: () => context.client.call("telemetry.status"), set: (on) => context.client.call("telemetry.set", on) };
  let config;
  try {
    config = loadConfig(context.paths.config);
  } catch {
    config = undefined;
  }
  const local = new Telemetry({ dataDir: context.paths.dataDir, source: "host", env: context.env ?? process.env, config: () => config, fetch: async () => ({ status: 202 }) });
  return { status: async () => local.status(), set: async (on) => local.setEnabled(on) };
}

const LOCKS = {
  DO_NOT_TRACK: "DO_NOT_TRACK=1 is set",
  BOTKINS_TELEMETRY: "BOTKINS_TELEMETRY=0 is set",
  config: "the config says telemetry.enabled: false",
};

function words(status) {
  const lines = ["Usage and diagnostics: " + (status.enabled ? "on" : "off") + (status.locked ? " (" + (LOCKS[status.locked] ?? status.locked) + ")" : ""), "Object ID: " + status.objectId, "Device ID: " + status.deviceId];
  if (status.trial) lines.push("This is a trial run: it never sends.");
  return lines.join("\n");
}

const statusCommand = {
  summary: "Say whether usage and diagnostics are on, and show the Object and Device IDs",
  usage: "botkins telemetry status",
  async run(context) {
    if (context.args.length) throw usage("`botkins telemetry status` takes no words.");
    const status = await (await telemetryOf(context)).status();
    context.print(status, words(status));
  },
};

const set = (on) => ({
  summary: on ? "Turn usage and diagnostics on" : "Turn usage and diagnostics off, and drop what waits to be sent",
  usage: "botkins telemetry " + (on ? "on" : "off"),
  async run(context) {
    if (context.args.length) throw usage("`botkins telemetry " + (on ? "on" : "off") + "` takes no words.");
    const store = await telemetryOf(context);
    const status = await store.set(on);
    const blocked = on && !status.enabled && status.locked;
    context.print(status, blocked ? "It stays off: " + (LOCKS[status.locked] ?? status.locked) + "." : words(status));
  },
});

export const telemetryCommands = {
  resources: {
    summary: "Show compute capacity and recent commands on this computer",
    usage: "botkins resources [--json]",
    async run(context) {
      if (context.args.length) throw usage("Choose botkins resources or botkins resources --json.");
      const view = await context.client.call("resources");
      const { cores, pressure, runnable } = view.metrics;
      context.print(view, [
        cores + " CPUs · " + view.capacity + " workers · " + view.isolation,
        "Runnable " + (runnable ?? "unavailable") + " · CPU pressure " + (pressure == null ? "unavailable" : pressure + "%"),
        ...view.jobs.map(j => [j.botName || "Computer", j.kind, j.state, j.reason, j.workers + " workers", Math.round(j.cpuMs) + " ms CPU"].filter(Boolean).join(" · ")),
      ].join("\n"));
    },
  },
  telemetry: {
    summary: "Usage and diagnostics: on, off, or status",
    details: "On by default. It sends feature use, timings, errors, crashes and hangs as fixed codes and numbers, with a random Object ID and Device ID. It never sends what you write, what your bots say, file names, names, emails or addresses. Also off with DO_NOT_TRACK=1, BOTKINS_TELEMETRY=0, or `botkins config set telemetry.enabled false`. See docs/telemetry.md.",
    commands: { status: statusCommand, on: set(true), off: set(false) },
  },
  ids: {
    summary: "Print this computer's Object ID and Device ID",
    usage: "botkins ids",
    details: "Random ids, not made from your account or this computer. Add them to a bug report so a report and its diagnostics can be matched.",
    async run(context) {
      if (context.args.length) throw usage("`botkins ids` takes no words.");
      const status = await (await telemetryOf(context)).status();
      const ids = { objectId: status.objectId, devices: [{ deviceId: status.deviceId, source: status.source ?? "host", current: true }] };
      context.print(ids, "Object ID: " + ids.objectId + "\nDevice ID: " + status.deviceId + " (this computer)");
    },
  },
};

export { lockedOff };
