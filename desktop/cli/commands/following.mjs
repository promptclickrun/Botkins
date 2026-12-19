// Goals > Following up (`botkins following`): the owner's private follow-up rows.
import { table, usage } from "../output.mjs";
import { safe } from "./tools.mjs";

const when = (ms) => new Date(ms).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const STATE = { pending: "Check pending", waiting: "Waiting", snoozed: "Snoozed" };

function list(part) {
  if (!part.following.length) return "Nothing to follow up on.";
  return table(
    ["WHAT", "NEXT", "WHEN", "STATE", "ID"],
    part.following.map((r) => [safe(r.title), safe(r.next), when(r.nextCheckAt), r.checkPending ? STATE.pending : STATE[r.state], r.matterId]),
  );
}

const change = (name, type, summary, extra) => ({
  summary,
  usage: "botkins following " + name + " <id>" + (extra ? " " + extra.usage : ""),
  async run(context) {
    const [matterId, value] = context.args;
    if (!matterId || (extra && !value)) throw usage("Give the follow-up's id from `botkins following list`" + (extra ? " and " + extra.what : "") + ".");
    const result = await context.client.call("following.change", { type, matterId, ...(extra ? extra.field(value) : {}) });
    context.print(result, () => "Done.");
  },
});

export const followingCommands = {
  following: {
    summary: "Goals > Following up: what your agents follow up on for you",
    details: "Only what you asked to track and what an agent committed to do. Each row is private to you, even when it is linked to a shared goal.",
    commands: {
      list: {
        summary: "Show active follow-ups",
        usage: "botkins following list",
        async run(context) {
          context.print(await context.client.call("following.list"), list);
        },
      },
      show: {
        summary: "Show a follow-up's source and history",
        usage: "botkins following show <id>",
        async run(context) {
          if (context.args.length !== 1) throw usage("Give the follow-up's id from `botkins following list`.");
          const detail = await context.client.call("following.show", context.args[0]);
          context.print(detail, (d) => [
            "Source: " + safe(d.sourceId ?? ""),
            ...(d.events ?? []).map((e) => "  " + when(e.at) + " " + e.kind),
            ...(d.history ?? []).map((h) => "  " + when(h.at) + " " + h.outcome + ": " + safe(h.summary)),
          ].join("\n"));
        },
      },
      snooze: change("snooze", "snooze", "Check again later", {
        usage: "<time>", what: "when to check again (an ISO 8601 time)",
        field: (value) => {
          const at = Date.parse(value);
          if (!Number.isFinite(at)) throw usage("Give the time as ISO 8601, for example 2026-12-21T09:00.");
          return { nextCheckAt: at };
        },
      }),
      handled: change("handled", "handle", "Mark a follow-up handled"),
      stop: change("stop", "stop", "Stop tracking a follow-up"),
      link: change("link", "linkGoal", "Link a follow-up to a goal, or unlink it with `none`", {
        usage: "<goal-id|none>", what: "the goal's id or none",
        field: (value) => ({ goalId: value === "none" ? null : value }),
      }),
      change: {
        summary: "Make one change given as JSON (what the app sends)",
        usage: "botkins following change <json>",
        async run(context) {
          let input;
          try {
            input = JSON.parse(context.args.join(" "));
          } catch {
            throw usage("Give the change as JSON, for example {\"type\":\"handle\",\"matterId\":\"m-…\"}.");
          }
          context.print(await context.client.call("following.change", input), () => "Done.");
        },
      },
    },
  },
};
