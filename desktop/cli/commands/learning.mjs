// `botkins learning status|on|off|updates on|off|agent <bot> on|off`: whether agents learn as you go
// (desktop/learning-policy.mjs, "learning-policy-v1"). Each change carries a request id, so a retried
// command never applies twice. Each agent's detailed history stays in `botkins bots learning`.
import { randomUUID } from "node:crypto";
import { usage } from "../output.mjs";

const CONSENT = { unset: "not answered yet", skipped: "skipped at setup", yes: "yes", no: "no", legacy: "kept from before" };

function words(view) {
  if (!view?.available) return view?.recovery?.message ?? "Learning settings aren't available on this computer yet.";
  const lines = [
    "Learn as you go: " + (view.on ? "on" : "off") + " (" + (CONSENT[view.consent?.state] ?? view.consent?.state) + ")",
    "Show learning updates: " + (view.showUpdates ? "on" : "off"),
    ...(view.agents ?? []).map((a) => "  " + a.id + ": " + (a.learning ? "learning" : a.on ? "off on this computer" : "off for this agent")),
  ];
  return lines.join("\n");
}

/** One change against the revision just read, so a change made meanwhile on another device is never overwritten. */
async function change(context, fields) {
  const view = await context.client.call("learning.status");
  if (!view?.available) throw usage(view?.recovery?.message ?? "Learning settings aren't available on this computer yet.");
  const result = await context.client.call("learning.set", { requestId: "cli-" + randomUUID(), expectedRevision: view.revision, ...fields });
  if (result?.reason === "conflict") throw usage("Learning changed on another device just now. Run the command again.");
  return result;
}
const answer = (result) => result?.view ?? result;

const status = {
  summary: "Say whether agents learn as you go and whether learning updates show",
  usage: "botkins learning status",
  async run(context) {
    if (context.args.length) throw usage("`botkins learning status` takes no words.");
    const view = await context.client.call("learning.status");
    context.print(view, words(view));
  },
};

const learn = (on) => ({
  summary: on ? "Let agents learn from your corrections and what works" : "Stop automatic learning; history stays reviewable",
  usage: "botkins learning " + (on ? "on" : "off"),
  async run(context) {
    if (context.args.length) throw usage("`botkins learning " + (on ? "on" : "off") + "` takes no words.");
    const result = await change(context, { learn: on });
    context.print(result, words(answer(result)));
  },
});

const updates = {
  summary: "Show learning updates in the Feed, or keep them quiet in history",
  usage: "botkins learning updates <on|off>",
  async run(context) {
    const [value] = context.args;
    if (context.args.length !== 1 || !["on", "off"].includes(value)) throw usage("Choose botkins learning updates on or off.");
    const result = await change(context, { showUpdates: value === "on" });
    context.print(result, words(answer(result)));
  },
};

const agent = {
  summary: "Turn learning on or off for one agent; the computer's switch still wins",
  usage: "botkins learning agent <bot-id> <on|off>",
  async run(context) {
    const [botId, value] = context.args;
    if (context.args.length !== 2 || !["on", "off"].includes(value)) throw usage("Name the agent's id, then on or off.");
    const result = await change(context, { agent: { botId, on: value === "on" } });
    context.print(result, words(answer(result)));
  },
};

export const learningCommands = {
  learning: {
    summary: "Whether agents learn as you go: status, on, off, updates, agent",
    details: "Agents learn from your corrections and what works, then quietly improve after chats. This may use more of your AI plan. Updates are quiet unless you turn them on; turning updates on never turns learning on. Off stops collection, reviews and pending writes; explicit memory requests, tracking and reminders still work.",
    commands: { status, on: learn(true), off: learn(false), updates, agent },
  },
};
